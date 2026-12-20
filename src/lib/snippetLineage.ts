import { normalizeLanguage } from './syntax';
import type {
  ChatSession,
  CodeSnippet,
  SavedSnippetRef,
  SnippetActionKind,
  SupportedLanguage,
} from '../types/vault';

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

export const CHAT_GROUP_TAG = 'chat-group';

export interface ChatCodeBlockEntry {
  messageId: string;
  messageVersion?: number;
  blockIndex: number;
  prompt: string;
  model?: string;
  createdAt: number;
  block: ExtractedCodeBlock;
}

/**
 * Extracts all complete (closed, non-empty) fenced code blocks across every assistant
 * message in a chat session, in chronological order.
 */
export function extractSessionCodeBlocks(
  session: ChatSession,
  opts?: { excludeMessageId?: string }
): ChatCodeBlockEntry[] {
  const entries: ChatCodeBlockEntry[] = [];
  let lastUserPrompt = '';

  for (const msg of session.messages) {
    if (msg.role === 'user') {
      lastUserPrompt = msg.content;
      continue;
    }
    if (opts?.excludeMessageId && msg.id === opts.excludeMessageId) {
      continue;
    }
    const messageVersion =
      msg.versions && msg.versions.length > 1
        ? (msg.activeVersionIndex ?? msg.versions.length - 1) + 1
        : undefined;
    const blocks = extractFencedCodeBlocks(msg.content);
    blocks.forEach((block, blockIndex) => {
      entries.push({
        messageId: msg.id,
        messageVersion,
        blockIndex,
        prompt: lastUserPrompt,
        model: msg.model,
        createdAt: msg.createdAt,
        block,
      });
    });
  }

  return entries;
}

/**
 * Finds the live parent tree node representing a chat session's saved snippet group.
 */
export function findSessionCollectionRoot(
  sessionId: string,
  snippets: CodeSnippet[]
): CodeSnippet | undefined {
  return snippets.find(
    (s) => !s.parentId && s.sourceSessionId === sessionId && s.tags.includes(CHAT_GROUP_TAG)
  );
}

/**
 * Finds the live snippet (if any) corresponding to a specific chat code block:
 * matches either provenance (`sourceSessionId`, `sourceMessageId`, `sourceBlockIndex`,
 * `sourceVersion`) or a live snippet referenced by `msg.savedSnippets` with identical code.
 */
export function findSavedSnippetForChatBlock(
  entry: ChatCodeBlockEntry,
  session: ChatSession,
  snippets: CodeSnippet[]
): CodeSnippet | undefined {
  const byProvenance = snippets.find(
    (s) =>
      s.sourceSessionId === session.id &&
      s.sourceMessageId === entry.messageId &&
      s.sourceBlockIndex === entry.blockIndex &&
      (s.sourceVersion ?? 1) === (entry.messageVersion ?? 1)
  );
  if (byProvenance) return byProvenance;

  const msg = session.messages.find((m) => m.id === entry.messageId);
  if (msg?.savedSnippets?.length) {
    const liveIds = new Set(msg.savedSnippets.map((r) => r.id));
    return snippets.find(
      (s) =>
        liveIds.has(s.id) &&
        s.code === entry.block.code &&
        (!entry.block.rawLanguage || s.language === entry.block.language)
    );
  }
  return undefined;
}

/**
 * Returns true if the given chat code block already corresponds to a live snippet.
 */
export function isChatBlockAlreadySaved(
  entry: ChatCodeBlockEntry,
  session: ChatSession,
  snippets: CodeSnippet[]
): boolean {
  return Boolean(findSavedSnippetForChatBlock(entry, session, snippets));
}

export interface MessageSnippetStats {
  total: number;
  saved: number;
  unsaved: number;
  entries: ChatCodeBlockEntry[];
  savedByIndex: Record<number, CodeSnippet | undefined>;
  existingRoot?: CodeSnippet;
}

export function getMessageSnippetStats(
  session: ChatSession,
  messageId: string,
  snippets: CodeSnippet[]
): MessageSnippetStats {
  const entries = extractSessionCodeBlocks(session).filter((e) => e.messageId === messageId);
  const savedByIndex: Record<number, CodeSnippet | undefined> = {};
  let saved = 0;
  for (const entry of entries) {
    const found = findSavedSnippetForChatBlock(entry, session, snippets);
    savedByIndex[entry.blockIndex] = found;
    if (found) saved += 1;
  }
  return {
    total: entries.length,
    saved,
    unsaved: entries.length - saved,
    entries,
    savedByIndex,
    existingRoot: findSessionCollectionRoot(session.id, snippets),
  };
}

export interface SessionSnippetGroupStats {
  total: number;
  unsaved: number;
  alreadySaved: number;
  entries: ChatCodeBlockEntry[];
  unsavedEntries: ChatCodeBlockEntry[];
  existingRoot?: CodeSnippet;
}

export function getSessionSnippetStats(
  session: ChatSession,
  snippets: CodeSnippet[],
  opts?: { excludeMessageId?: string }
): SessionSnippetGroupStats {
  const entries = extractSessionCodeBlocks(session, opts);
  const unsavedEntries = entries.filter((e) => !isChatBlockAlreadySaved(e, session, snippets));
  return {
    total: entries.length,
    unsaved: unsavedEntries.length,
    alreadySaved: entries.length - unsavedEntries.length,
    entries,
    unsavedEntries,
    existingRoot: findSessionCollectionRoot(session.id, snippets),
  };
}

export interface CreateSessionSnippetGroupInput {
  session: ChatSession;
  existingSnippets: CodeSnippet[];
  targetProjectId: string;
  model?: string;
  excludeMessageId?: string;
  /** Optional: restrict saving to a single assistant message in the session. */
  onlyMessageId?: string;
  /** Optional (used with `onlyMessageId`): restrict saving to one 0-based fenced block index. */
  onlyBlockIndex?: number;
  now?: number;
  makeId?: () => string;
}

export interface CreateSessionSnippetGroupResult {
  root: CodeSnippet | null;
  rootCreated: boolean;
  created: CodeSnippet[];
  alreadySavedCount: number;
  totalCount: number;
  savedRefsByMessageId: Record<string, SavedSnippetRef[]>;
}

/**
 * Groups unsaved code blocks from a chat session (or a single message / single block)
 * as child snippets under one shared parent node so they appear together in the
 * Snippets expandable tree without duplicates.
 */
export function createSessionSnippetGroup({
  session,
  existingSnippets,
  targetProjectId,
  model,
  excludeMessageId,
  onlyMessageId,
  onlyBlockIndex,
  now = Date.now(),
  makeId = () => `snip-${crypto.randomUUID()}`,
}: CreateSessionSnippetGroupInput): CreateSessionSnippetGroupResult {
  const stats = getSessionSnippetStats(session, existingSnippets, { excludeMessageId });
  const scopedEntries = stats.entries.filter((e) => {
    if (onlyMessageId && e.messageId !== onlyMessageId) return false;
    if (onlyBlockIndex !== undefined && e.blockIndex !== onlyBlockIndex) return false;
    return true;
  });
  const scopedUnsaved = scopedEntries.filter(
    (e) => !isChatBlockAlreadySaved(e, session, existingSnippets)
  );
  const scopedAlreadySaved = scopedEntries.length - scopedUnsaved.length;

  if (scopedUnsaved.length === 0) {
    return {
      root: stats.existingRoot ?? null,
      rootCreated: false,
      created: [],
      alreadySavedCount: scopedAlreadySaved,
      totalCount: scopedEntries.length,
      savedRefsByMessageId: {},
    };
  }

  const rootTitle = session.title.trim() || 'Gemma AI Chat';
  const rootCreated = !stats.existingRoot;
  const root: CodeSnippet = stats.existingRoot
    ? { ...stats.existingRoot, updatedAt: now }
    : {
        id: makeId(),
        projectId: targetProjectId,
        sourceSessionId: session.id,
        version: 1,
        title: rootTitle,
        language: 'markdown',
        code: [
          `# ${rootTitle}`,
          '',
          `Saved code snippets extracted from Gemma AI chat session "${rootTitle}".`,
          '',
          ...stats.entries.map((e, idx) => {
            const lineCount = e.block.code.split('\n').length;
            const firstLine =
              e.block.code
                .split('\n')
                .find((l) => l.trim().length > 0)
                ?.trim()
                .slice(0, 60) || 'Snippet';
            return `${idx + 1}. \`${e.block.language}\` (${lineCount} lines) — ${firstLine}`;
          }),
        ].join('\n'),
        notes: [
          `Parent group node for Gemma AI chat "${rootTitle}".`,
          `Session ID: ${session.id}`,
          `Captured: ${new Date(now).toISOString()}`,
        ].join('\n'),
        tags: ['gemma', CHAT_GROUP_TAG],
        favorite: false,
        createdAt: now,
        updatedAt: now,
      };

  const created: CodeSnippet[] = [];
  const savedRefsByMessageId: Record<string, SavedSnippetRef[]> = {};
  const totalInSession = stats.entries.length;
  const posByEntry = new Map<ChatCodeBlockEntry, number>();
  stats.entries.forEach((e, idx) => posByEntry.set(e, idx + 1));

  scopedUnsaved.forEach((entry, i) => {
    const seqNum = posByEntry.get(entry) ?? i + 1;
    const firstLine =
      entry.block.code
        .split('\n')
        .find((l) => l.trim().length > 0)
        ?.trim()
        .slice(0, 48) || 'Snippet';
    const promptSummary = entry.prompt.trim().replace(/\s+/g, ' ').slice(0, 220);
    const versionTag = entry.messageVersion ? ` (v${entry.messageVersion})` : '';
    const title = `${seqNum}/${totalInSession} · ${entry.block.language.toUpperCase()}${versionTag} · ${firstLine}`;
    const resolvedModel = entry.model || model;
    const noteLines = [
      `Saved from Gemma AI chat "${root.title}"${versionTag} (snippet ${seqNum} of ${totalInSession})`,
      resolvedModel ? `Model: ${resolvedModel}` : '',
      `Captured: ${new Date(now).toISOString()}`,
      promptSummary ? `Prompt: ${promptSummary}` : '',
    ].filter(Boolean);

    const child: CodeSnippet = {
      id: makeId(),
      projectId: root.projectId,
      parentId: root.id,
      derivedAction: 'chat',
      sourceSessionId: session.id,
      sourceMessageId: entry.messageId,
      ...(entry.messageVersion !== undefined ? { sourceVersion: entry.messageVersion } : {}),
      sourceBlockIndex: entry.blockIndex,
      version: (root.version ?? 1) + 1,
      title,
      language: entry.block.language,
      code: entry.block.code,
      notes: noteLines.join('\n'),
      tags: ['gemma', 'gemma-ai'],
      favorite: false,
      createdAt: now + 1 + i,
      updatedAt: now + 1 + i,
    };
    created.push(child);

    const ref: SavedSnippetRef = {
      id: child.id,
      title: child.title,
      parentId: root.id,
      parentTitle: root.title,
    };
    if (savedRefsByMessageId[entry.messageId]) {
      savedRefsByMessageId[entry.messageId].push(ref);
    } else {
      savedRefsByMessageId[entry.messageId] = [ref];
    }
  });

  return {
    root,
    rootCreated,
    created,
    alreadySavedCount: scopedAlreadySaved,
    totalCount: scopedEntries.length,
    savedRefsByMessageId,
  };
}

