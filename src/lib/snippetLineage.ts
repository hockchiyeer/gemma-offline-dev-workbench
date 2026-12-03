import { normalizeLanguage } from './syntax';
import type { ChatSession, CodeSnippet, SnippetActionKind, SnippetOrigin, SupportedLanguage } from '../types/vault';

export interface ExtractedCodeBlock {
  code: string;
  language: SupportedLanguage;
  rawLanguage: string;
}

export interface SnippetTreeNode {
  snippet: CodeSnippet;
  depth: number;
  childCount: number;
  parentTitle?: string;
}

const ACTION_LABELS: Record<SnippetActionKind, string> = {
  explain: 'Explain',
  debug: 'Debug',
  refactor: 'Refactor',
  expand: 'Expand',
  'unit-tests': 'Unit Tests',
  edit: 'Edit',
  chat: 'AI Variant',
};

export function formatActionLabel(kind?: SnippetActionKind): string {
  if (!kind) return 'Variant';
  return ACTION_LABELS[kind] || 'Variant';
}

/**
 * Extracts all non-empty fenced code blocks (```lang ... ``` or ~~~lang ... ~~~)
 * from a Markdown response produced by a local Gemma model.
 */
export function extractFencedCodeBlocks(markdown: string): ExtractedCodeBlock[] {
  if (!markdown) return [];
  const normalized = markdown.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const blocks: ExtractedCodeBlock[] = [];

  let i = 0;
  while (i < lines.length) {
    const openMatch = lines[i].match(/^\s*(`{3,}|~{3,})\s*([a-zA-Z0-9_+-]*)/);
    if (!openMatch) {
      i++;
      continue;
    }

    const fenceToken = openMatch[1];
    const fenceChar = fenceToken[0];
    const fenceLen = fenceToken.length;
    const rawLanguage = (openMatch[2] || '').trim();
    const closeRegex = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);

    const bodyLines: string[] = [];
    i++;
    while (i < lines.length && !closeRegex.test(lines[i])) {
      bodyLines.push(lines[i]);
      i++;
    }
    // A fence that never closes means the reply was cut off (token limit, Stop, or network abort):
    // the code is incomplete, so it must not be saved as a new snippet version.
    const closed = i < lines.length && closeRegex.test(lines[i]);
    if (closed) {
      i++;
    }

    const code = bodyLines.join('\n').replace(/^\n+|\n+$/g, '');
    if (closed && code.trim().length > 0) {
      blocks.push({
        code,
        rawLanguage,
        language: normalizeLanguage(rawLanguage || 'typescript'),
      });
    }
  }

  return blocks;
}

/**
 * Whether a finished Gemma reply should be saved automatically as child snippets.
 * "Explain" replies typically quote illustrative fragments while explaining rather than
 * producing a new refined version of the code; those fragments can still be saved via
 * the code block's Save Snippet button.
 */
export function shouldAutoSaveChildSnippets(kind: SnippetActionKind): boolean {
  // 'edit' replies are reviewed and applied explicitly (see EditProposalCard), never auto-saved.
  return kind !== 'explain' && kind !== 'edit';
}

export function inferActionKindFromPrompt(
  prompt: string,
  explicit?: SnippetActionKind
): SnippetActionKind {
  if (explicit) return explicit;
  const p = prompt.toLowerCase();
  if (p.includes('unit test') || p.includes('test suite') || p.includes('boundary conditions')) {
    return 'unit-tests';
  }
  if (p.includes('refactor') || p.includes('modularity')) {
    return 'refactor';
  }
  if (p.includes('bug') || p.includes('debug') || p.includes('audit') || p.includes('security flaw')) {
    return 'debug';
  }
  if (p.includes('implement or expand') || p.includes('expand this snippet') || p.includes('todo')) {
    return 'expand';
  }
  if (p.includes('explain how this snippet')) {
    return 'explain';
  }
  return 'chat';
}

export interface CreateChildSnippetsInput {
  parent: CodeSnippet;
  blocks: ExtractedCodeBlock[];
  actionKind: SnippetActionKind;
  prompt: string;
  model?: string;
  now?: number;
  makeId?: () => string;
}

/**
 * Creates one or more traceable child CodeSnippet entries beneath `parent`
 * from AI-generated code blocks, recording version, provenance, and prompt context.
 */
export function createChildSnippets({
  parent,
  blocks,
  actionKind,
  prompt,
  model,
  now = Date.now(),
  makeId = () => `snip-${crypto.randomUUID()}`,
}: CreateChildSnippetsInput): CodeSnippet[] {
  if (blocks.length === 0) return [];

  const nextVersion = (parent.version ?? 1) + 1;
  const actionLabel = formatActionLabel(actionKind);
  const actionTag = actionKind === 'chat' ? 'gemma-ai' : actionKind;
  const cleanTags = Array.from(new Set([...(parent.tags || []), actionTag]));
  const timestampText = new Date(now).toISOString();
  const promptSummary = prompt.trim().replace(/\s+/g, ' ').slice(0, 220);

  const baseParentTitle =
    parent.title.replace(/^v\d+\s+[^·]+·\s*/i, '').trim() || parent.title;

  return blocks.map((block, index) => {
    const partSuffix = blocks.length > 1 ? ` (${index + 1}/${blocks.length})` : '';
    const title = `v${nextVersion} ${actionLabel}${partSuffix} · ${baseParentTitle}`;
    const noteLines = [
      `Derived via ${actionLabel} from "${parent.title}" (v${parent.version ?? 1})`,
      model ? `Model: ${model}` : '',
      `Captured: ${timestampText}`,
      promptSummary ? `Prompt: ${promptSummary}` : '',
    ].filter(Boolean);

    return {
      id: makeId(),
      projectId: parent.projectId,
      parentId: parent.id,
      derivedAction: actionKind,
      version: nextVersion,
      title,
      language: block.rawLanguage ? block.language : parent.language,
      code: block.code,
      notes: noteLines.join('\n'),
      tags: cleanTags,
      favorite: false,
      createdAt: now + index,
      updatedAt: now + index,
    };
  });
}

/**
 * Orders a list of (possibly filtered) snippets into a depth-first hierarchy
 * where child snippets appear immediately beneath their parent in chronological
 * creation order (`createdAt` ascending). Orphans whose parent is absent from
 * `visibleSnippets` (e.g. due to a filter or deleted ancestor) are promoted safely
 * to top level while preserving their `parentTitle` when found in `allSnippets`.
 */
export function buildSnippetTree(
  visibleSnippets: CodeSnippet[],
  allSnippets: CodeSnippet[] = visibleSnippets
): SnippetTreeNode[] {
  const visibleMap = new Map<string, CodeSnippet>();
  const allMap = new Map<string, CodeSnippet>();
  for (const s of allSnippets) {
    allMap.set(s.id, s);
  }
  for (const s of visibleSnippets) {
    visibleMap.set(s.id, s);
  }

  const childrenByParent = new Map<string, CodeSnippet[]>();
  const roots: CodeSnippet[] = [];

  for (const s of visibleSnippets) {
    if (s.parentId && s.parentId !== s.id && visibleMap.has(s.parentId)) {
      const list = childrenByParent.get(s.parentId);
      if (list) {
        list.push(s);
      } else {
        childrenByParent.set(s.parentId, [s]);
      }
    } else {
      roots.push(s);
    }
  }

  // Sort each parent's direct children chronologically so refined versions append beneath in order.
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.createdAt - b.createdAt || a.updatedAt - b.updatedAt);
  }

  const totalChildCount = new Map<string, number>();
  for (const s of allSnippets) {
    if (s.parentId && s.parentId !== s.id) {
      totalChildCount.set(s.parentId, (totalChildCount.get(s.parentId) || 0) + 1);
    }
  }

  const result: SnippetTreeNode[] = [];
  const visited = new Set<string>();

  const walk = (snippet: CodeSnippet, depth: number) => {
    if (visited.has(snippet.id)) return;
    visited.add(snippet.id);

    const parent = snippet.parentId ? allMap.get(snippet.parentId) : undefined;
    result.push({
      snippet,
      depth,
      childCount: totalChildCount.get(snippet.id) || 0,
      parentTitle: parent?.title,
    });

    const kids = childrenByParent.get(snippet.id);
    if (kids) {
      for (const child of kids) {
        walk(child, depth + 1);
      }
    }
  };

  for (const root of roots) {
    walk(root, 0);
  }

  // Defensive pass in case of a cycle in malformed imported data.
  for (const s of visibleSnippets) {
    if (!visited.has(s.id)) {
      walk(s, 0);
    }
  }

  return result;
}

export interface SnippetSnapshot {
  code: string;
  language: SupportedLanguage;
  truncated: boolean;
}

/**
 * Extracts the fenced code snapshot for an attached source snippet from `ChatMessage.sentContext`
 * when the original snippet has since been deleted from the Snippets tab.
 */
export function extractSnippetSnapshotFromSentContext(
  sentContext: string | undefined,
  attachmentTitle: string
): SnippetSnapshot | null {
  if (!sentContext || !attachmentTitle.trim()) return null;
  const lines = sentContext.replace(/\r\n?/g, '\n').split('\n');
  const wanted = attachmentTitle.trim();
  const headerRe = /^---\s+SNIPPET:\s*(.+?)\s*\(([^()]+)\)\s*---\s*$/;
  const nextSectionRe = /^(?:---\s+[A-Z]+:.*---\s*$|\[omitted to fit local context window:)/;

  let startIdx = -1;
  let headerLang = 'typescript';
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(headerRe);
    if (m && m[1].trim() === wanted) {
      startIdx = i + 1;
      headerLang = m[2].trim();
      break;
    }
  }
  if (startIdx < 0) return null;

  let endIdx = lines.length;
  for (let i = startIdx; i < lines.length; i++) {
    if (nextSectionRe.test(lines[i])) {
      endIdx = i;
      break;
    }
  }

  const section = lines.slice(startIdx, endIdx).join('\n');
  const blocks = extractFencedCodeBlocks(section);
  if (blocks.length === 0) return null;

  return {
    code: blocks[0].code,
    language: blocks[0].rawLanguage ? blocks[0].language : normalizeLanguage(headerLang),
    truncated: section.includes('[truncated to fit local context window]'),
  };
}

// ---------------------------------------------------------------------------------------------
// Duplicate detection and per-reply grouping
// ---------------------------------------------------------------------------------------------

/** Code compared for "is this already saved": line endings and surrounding blank space are ignored. */
export function normalizeCodeForMatch(code: string): string {
  return code.replace(/\r\n/g, '\n').trim();
}

/** A lookup from a code block's text to the snippet that already holds exactly that code. */
export function buildSavedCodeIndex(snippets: CodeSnippet[]): (code: string) => CodeSnippet | undefined {
  const byCode = new Map<string, CodeSnippet>();
  for (const s of snippets) {
    const key = normalizeCodeForMatch(s.code);
    if (key && !byCode.has(key)) byCode.set(key, s);
  }
  return (code) => byCode.get(normalizeCodeForMatch(code));
}

/** Prefix of the note written when a code block is saved on its own (not derived from a snippet). */
export const DIRECT_SAVE_NOTE_PREFIX = 'Saved directly from GemmaVault workspace';

/**
 * Finds the chat reply behind snippets that were saved before `origin` was recorded: a snippet saved
 * directly from a code block is matched to the assistant message that contains exactly that code.
 * Nothing is written; the result is only used to group the list.
 */
export function inferSnippetOrigins(sessions: ChatSession[], snippets: CodeSnippet[]): Map<string, SnippetOrigin> {
  const out = new Map<string, SnippetOrigin>();
  const wanted = snippets.filter((s) => !s.origin && !s.parentId && s.notes.startsWith(DIRECT_SAVE_NOTE_PREFIX));
  if (wanted.length === 0) return out;
  const byCode = new Map<string, SnippetOrigin>();
  for (const session of sessions) {
    session.messages.forEach((msg, i) => {
      if (msg.role !== 'assistant' || !msg.content) return;
      let prompt = '';
      for (let k = i - 1; k >= 0; k--) {
        if (session.messages[k].role === 'user') {
          prompt = session.messages[k].content;
          break;
        }
      }
      for (const block of extractFencedCodeBlocks(msg.content)) {
        const key = normalizeCodeForMatch(block.code);
        if (key && !byCode.has(key)) byCode.set(key, { sessionId: session.id, messageId: msg.id, prompt });
      }
    });
  }
  for (const s of wanted) {
    const hit = byCode.get(normalizeCodeForMatch(s.code));
    if (hit) out.set(s.id, hit);
  }
  return out;
}

export type SnippetListRow =
  | { kind: 'group'; key: string; prompt: string; count: number }
  | { kind: 'snippet'; node: SnippetTreeNode; groupKey?: string };

/**
 * The snippet tree with top-level snippets saved from the same chat reply bundled under one group
 * header (members, and anything derived from them, are indented one level). A reply with a single
 * saved snippet is left as a plain row.
 */
export function buildGroupedSnippetRows(
  visibleSnippets: CodeSnippet[],
  allSnippets: CodeSnippet[] = visibleSnippets,
  inferred: Map<string, SnippetOrigin> = new Map()
): SnippetListRow[] {
  const nodes = buildSnippetTree(visibleSnippets, allSnippets);
  const subtrees: SnippetTreeNode[][] = [];
  for (const node of nodes) {
    if (node.depth === 0 || subtrees.length === 0) subtrees.push([node]);
    else subtrees[subtrees.length - 1].push(node);
  }
  const originOf = (n: SnippetTreeNode): SnippetOrigin | undefined =>
    n.snippet.parentId ? undefined : n.snippet.origin ?? inferred.get(n.snippet.id);
  const members = new Map<string, SnippetTreeNode[][]>();
  for (const tree of subtrees) {
    const o = originOf(tree[0]);
    if (!o) continue;
    const list = members.get(o.messageId);
    if (list) list.push(tree);
    else members.set(o.messageId, [tree]);
  }
  const rows: SnippetListRow[] = [];
  const emitted = new Set<string>();
  for (const tree of subtrees) {
    const o = originOf(tree[0]);
    const group = o ? members.get(o.messageId) : undefined;
    if (!o || !group || group.length < 2) {
      for (const node of tree) rows.push({ kind: 'snippet', node });
      continue;
    }
    if (emitted.has(o.messageId)) continue;
    emitted.add(o.messageId);
    rows.push({ kind: 'group', key: o.messageId, prompt: o.prompt, count: group.length });
    const ordered = [...group].sort((a, b) => a[0].snippet.createdAt - b[0].snippet.createdAt);
    for (const member of ordered) {
      for (const node of member) rows.push({ kind: 'snippet', node: { ...node, depth: node.depth + 1 }, groupKey: o.messageId });
    }
  }
  return rows;
}
