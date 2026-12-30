import React, { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  BookmarkPlus,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Code2,
  Cpu,
  ExternalLink,
  GitBranch,
  Loader2,
  MessageSquarePlus,
  FilePenLine,
  Paperclip,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Settings2,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { withModelName,
  thinkingHeadroom,
  buildChatMessages,
  streamLocalChat,
  type ProbeResult,
} from '../lib/llmClient';
import {
  appendMessageVersion,
  getActiveVersionIndex,
  selectMessageVersion,
} from '../lib/chatVersions';
import { compactConversation } from '../lib/compaction';
import { hashText } from '../lib/editEngine';
import {
  EDIT_INSTRUCTION_BLOCK,
  MAX_AUTO_REPAIRS,
  buildProposalFromReply,
  repairPromptFor,
} from '../lib/editProposal';
import { inputBudgetTokens, planCompaction } from '../lib/contextEngine';
import { estimateMessagesTokens, estimateTokens, getCalibration, recordCalibrationSample } from '../lib/tokenEstimate';
import {
  BrowserWorkspaceConnection,
  isBrowserWorkspacePath,
  pickBrowserWorkspaceDirectory,
  registerBrowserFileSnapshot,
} from '../lib/browserWorkspace';
import { embeddingSettingFor, useWorkspace } from '../lib/useWorkspace';
import {
  browseServerWorkspace,
  cancelServerWorkspaceBrowse,
  saveLastWorkspacePath,
  WorkspaceConnection,
} from '../lib/workspaceClient';
import {
  assembleContextBlocks,
  buildMentionCandidates,
  describeUse,
  findMention,
  gatherWorkspaceContext,
  mentionFetchPlan,
  removeMention,
  type GatheredContext,
  type MentionCandidate,
} from '../lib/workspaceContext';
import {
  CODING_STARTER_CATEGORIES,
  CODING_STARTERS,
  filterCodingStarters,
  type CodingStarterCategory,
} from '../lib/codingStarters';
import { deriveSessionTitle, isDefaultSessionTitle } from '../lib/sessionNaming';
import type { BrowseWorkspaceResult, FileListItem, SymbolHit } from '../types/workspace';
import {
  extractSnippetSnapshotFromSentContext,
  getMessageSnippetStats,
  inferActionKindFromPrompt,
  shouldAutoSaveChildSnippets,
  type MessageSnippetStats,
} from '../lib/snippetLineage';
import type {
  ChatAttachmentRef,
  ChatMessage,
  ChatSession,
  ChatWorkspace,
  CodeSnippet,
  DocPage,
  EditTarget,
  GenerationStats,
  LocalRuntimeConfig,
  SavedSnippetRef,
  SnippetActionKind,
  SupportedLanguage,
} from '../types/vault';
import { ChatThreadJumpRail, extractConversationTurns } from './ChatThreadJumpRail';
import { CodeBlock } from './CodeBlock';
import { ContextBar } from './ContextBar';
import { EditProposalCard, type ApplyEditArgs, type SaveVersionArgs } from './EditProposalCard';
import { useConfirm } from './ConfirmDialog';
import { MarkdownRenderer } from './MarkdownRenderer';
import { MentionPopup, mentionOptionId } from './MentionPopup';
import { WorkspaceBar, type WorkspacePreview } from './WorkspaceBar';

interface AssistantPaneProps {
  sessions: ChatSession[];
  activeSessionId: string;
  onSelectSession: (id: string) => void;
  onCreateSession: () => void;
  onUpdateSession: (session: ChatSession, options?: { immediate?: boolean }) => void | Promise<void>;
  onDeleteSession: (id: string) => Promise<void>;
  snippets: CodeSnippet[];
  docs: DocPage[];
  runtimeConfig: LocalRuntimeConfig;
  probe: ProbeResult;
  probing: boolean;
  onRescanRuntime: () => Promise<void>;
  onOpenRuntimeModal: () => void;
  onSaveSnippetFromCode: (
    code: string,
    language: SupportedLanguage,
    parentSnippetId?: string,
    actionKind?: SnippetActionKind
  ) => Promise<void>;
  onSaveGeneratedSnippets: (input: {
    parentSnippetId: string;
    actionKind: SnippetActionKind;
    prompt: string;
    model?: string;
    assistantMarkdown: string;
  }) => Promise<SavedSnippetRef[]>;
  onSaveAllChatSnippets?: (
    session: ChatSession,
    opts?: { excludeMessageId?: string; messageId?: string; blockIndex?: number }
  ) => Promise<{ root: CodeSnippet | null; created: CodeSnippet[]; alreadySavedCount: number }>;
  onOpenSnippet?: (snippetId: string) => void;
  /** Overwrites a snippet's code if it still matches `expectedHash` (Edit mode "Apply to original"). */
  onApplyEditToSnippet?: (
    snippetId: string,
    newCode: string,
    expectedHash: string
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Saves edited code as a new child version of a snippet (Edit mode "Save as new version"). */
  onSaveEditAsVersion?: (input: {
    parentSnippetId: string;
    newCode: string;
    prompt: string;
    model?: string;
  }) => Promise<SavedSnippetRef | null>;
  queuedPrompt?: {
    prompt: string;
    attachments: ChatAttachmentRef[];
    actionKind?: SnippetActionKind;
  } | null;
  onClearQueuedPrompt: () => void;
  /** Reports active background/foreground generation progress so the app shell can display a live bar on other tabs. */
  onGeneratingChange?: (
    status: { active: true; label: string; waitSeconds: number; sessionId: string | null } | null
  ) => void;
  /** Incremented by the parent shell when "View live response" is clicked from another tab. */
  jumpToLiveNonce?: number;
}

const isAbortError = (err: unknown): boolean =>
  Boolean(err && typeof err === 'object' && 'name' in err && (err as { name?: string }).name === 'AbortError');

export const AssistantPane: React.FC<AssistantPaneProps> = ({
  sessions,
  activeSessionId,
  onSelectSession,
  onCreateSession,
  onUpdateSession,
  onDeleteSession,
  snippets,
  docs,
  runtimeConfig,
  probe,
  probing,
  onRescanRuntime,
  onOpenRuntimeModal,
  onSaveSnippetFromCode,
  onSaveGeneratedSnippets,
  onSaveAllChatSnippets,
  onOpenSnippet,
  onApplyEditToSnippet,
  onSaveEditAsVersion,
  queuedPrompt,
  onClearQueuedPrompt,
  onGeneratingChange,
  jumpToLiveNonce = 0,
}) => {
  const confirm = useConfirm();
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<ChatAttachmentRef[]>([]);
  const [pendingActionKind, setPendingActionKind] = useState<SnippetActionKind | undefined>(
    undefined
  );
  const [showAttachDrawer, setShowAttachDrawer] = useState(false);
  const [streaming, setStreaming] = useState(false);
  const [streamingSessionId, setStreamingSessionId] = useState<string | null>(null);
  const [streamingDraft, setStreamingDraft] = useState<{ msgId: string; text: string } | null>(
    null
  );
  const [thinkingText, setThinkingText] = useState('');
  const [modelLoaded, setModelLoaded] = useState(false);
  const [waitSeconds, setWaitSeconds] = useState(0);
  const [contextTrimmed, setContextTrimmed] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [gathering, setGathering] = useState(false);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  // Follow-up queued after an edit reply whose blocks did not match; sent once the runtime is idle.
  const [pendingRepair, setPendingRepair] = useState<{
    prompt: string;
    attachments: ChatAttachmentRef[];
    attempt: number;
  } | null>(null);
  const [expandedAttachmentKeys, setExpandedAttachmentKeys] = useState<Record<string, boolean>>({});
  const [starterCategory, setStarterCategory] = useState<'all' | CodingStarterCategory>('all');
  const [starterQuery, setStarterQuery] = useState('');
  const [isRenamingSession, setIsRenamingSession] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [highlightedTurnId, setHighlightedTurnId] = useState<string | null>(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const latestDraftRef = useRef<string>('');
  const latestThinkingRef = useRef<string>('');
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const messageRefs = useRef<Record<string, HTMLElement | null>>({});
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const pendingJumpToLiveRef = useRef(false);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) || sessions[0] || null,
    [sessions, activeSessionId]
  );

  const [savingMessageKey, setSavingMessageKey] = useState<string | null>(null);

  const conversationTurns = useMemo(
    () => extractConversationTurns(activeSession?.messages || []),
    [activeSession?.messages]
  );

  const handleSaveMessageSnippets = async (
    messageId: string,
    blockIndex?: number
  ) => {
    if (!activeSession || !onSaveAllChatSnippets || savingMessageKey) return;
    const stats = getMessageSnippetStats(activeSession, messageId, snippets);
    if (blockIndex === undefined && stats.unsaved === 0) {
      if (stats.existingRoot && onOpenSnippet) {
        onOpenSnippet(stats.existingRoot.id);
      }
      return;
    }
    const key = blockIndex !== undefined ? `${messageId}:${blockIndex}` : messageId;
    setSavingMessageKey(key);
    try {
      await onSaveAllChatSnippets(activeSession, {
        excludeMessageId: streamingDraft?.msgId,
        messageId,
        blockIndex,
      });
    } finally {
      setSavingMessageKey(null);
    }
  };

  const renderMessageSaveAllButton = (
    msg: ChatMessage,
    msgStats: MessageSnippetStats,
    placement: 'top' | 'bottom'
  ) => {
    if (!onSaveAllChatSnippets || msgStats.total === 0) return null;
    const allSaved = msgStats.unsaved === 0;
    const partiallySaved = msgStats.saved > 0 && msgStats.unsaved > 0;
    const isBusy = savingMessageKey === msg.id || savingMessageKey?.startsWith(`${msg.id}:`);
    const label = isBusy
      ? 'Saving…'
      : allSaved
      ? `Saved (${msgStats.total})`
      : partiallySaved
      ? `Save All (${msgStats.saved}/${msgStats.total})`
      : `Save All (${msgStats.total})`;
    const title = allSaved
      ? msgStats.existingRoot && onOpenSnippet
        ? `All ${msgStats.total} snippets are saved — click to open "${msgStats.existingRoot.title}" in Snippets`
        : `All ${msgStats.total} snippets in this reply are saved`
      : partiallySaved
      ? `${msgStats.saved} of ${msgStats.total} snippets saved — click to save the remaining ${msgStats.unsaved} under the same tree node`
      : `Save all ${msgStats.total} code snippet${msgStats.total === 1 ? '' : 's'} in this reply under one expandable tree node in Snippets`;
    const ariaLabel = allSaved
      ? `All ${msgStats.total} snippets saved`
      : partiallySaved
      ? `Save remaining ${msgStats.unsaved} of ${msgStats.total} snippets`
      : `Save all ${msgStats.total} snippets`;

    return (
      <button
        type="button"
        data-save-all-placement={placement}
        onClick={() => void handleSaveMessageSnippets(msg.id)}
        disabled={
          Boolean(isBusy) || (allSaved && (!msgStats.existingRoot || !onOpenSnippet))
        }
        aria-pressed={allSaved}
        aria-label={ariaLabel}
        title={title}
        className={`inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px] font-medium whitespace-nowrap transition-colors disabled:opacity-60 ${
          allSaved
            ? 'border-teal-600/35 bg-teal-500/10 text-teal-800 hover:bg-teal-500/20 dark:border-teal-500/30 dark:bg-teal-500/15 dark:text-teal-300 dark:hover:bg-teal-500/25'
            : partiallySaved
            ? 'border-teal-600/50 bg-teal-500/15 text-teal-800 hover:bg-teal-600 hover:text-white dark:border-teal-400/50 dark:bg-teal-500/15 dark:text-teal-200 dark:hover:bg-teal-600 dark:hover:text-white'
            : 'border-teal-600/40 bg-teal-600 text-white hover:bg-teal-500 dark:border-teal-500/40 dark:bg-teal-600 dark:hover:bg-teal-500'
        }`}
      >
        {allSaved ? (
          <Check className="h-3 w-3 shrink-0" aria-hidden="true" />
        ) : (
          <BookmarkPlus className="h-3 w-3 shrink-0" aria-hidden="true" />
        )}
        <span>{label}</span>
      </button>
    );
  };

  const renderMessageRetryButton = (
    msg: ChatMessage,
    msgIndex: number,
    versionCount: number,
    placement: 'top' | 'bottom'
  ) => (
    <button
      type="button"
      data-retry-placement={placement}
      onClick={() => void handleRetryTurn(msgIndex - 1, msg.id)}
      disabled={streaming || compacting}
      aria-label={`Regenerate response as version ${msg.content.trim() ? versionCount + 1 : 1}`}
      title={
        msg.content.trim()
          ? `Re-run this prompt and save the new reply as v${versionCount + 1}`
          : 'Retry this prompt'
      }
      className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md border border-slate-200 bg-white px-2 text-[11px] font-medium whitespace-nowrap text-slate-600 transition-colors hover:border-teal-500/40 hover:bg-teal-50 hover:text-teal-700 disabled:cursor-not-allowed disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800/80 dark:text-slate-300 dark:hover:border-teal-500/40 dark:hover:bg-teal-950/40 dark:hover:text-teal-300"
    >
      <RotateCcw className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{msg.content.trim() ? `Retry (v${versionCount + 1})` : 'Retry'}</span>
    </button>
  );

  // Stop any in-flight local stream if the pane unmounts (e.g. vault auto-lock) so a late
  // completion can never write decrypted chat content after the key has been cleared.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  useEffect(() => {
    setActiveTurnId(conversationTurns[conversationTurns.length - 1]?.id || null);
  }, [activeSession?.id, conversationTurns]);

  useEffect(() => {
    setStarterCategory('all');
    setStarterQuery('');
    setIsRenamingSession(false);
    setRenameDraft('');
  }, [activeSession?.id]);

  const startRenameSession = () => {
    if (!activeSession) return;
    setRenameDraft(activeSession.title);
    setIsRenamingSession(true);
  };

  const cancelRenameSession = () => {
    setIsRenamingSession(false);
    setRenameDraft('');
  };

  const commitRenameSession = async () => {
    if (!activeSession) return;
    const trimmed = renameDraft.trim();
    setIsRenamingSession(false);
    if (!trimmed) return;
    if (trimmed === activeSession.title && activeSession.titleLocked) return;
    await onUpdateSession(
      {
        ...activeSession,
        title: trimmed,
        titleLocked: true,
        updatedAt: Date.now(),
      },
      { immediate: true }
    );
  };

  const filteredStarters = useMemo(
    () => filterCodingStarters(starterCategory, starterQuery),
    [starterCategory, starterQuery]
  );

  const isActivelyGenerating = streaming || compacting || gathering;
  const generationStatusLabel = gathering
    ? 'Reading project files…'
    : compacting
    ? 'Condensing earlier turns into a summary…'
    : !modelLoaded
    ? 'Loading model into memory… (first request after idle can take a minute)'
    : thinkingText
    ? 'Reasoning…'
    : 'Generating response…';

  // Preserve savedSnippets refs written to other messages while a reply was streaming.
  const mergePreservedSavedSnippets = (nextSession: ChatSession): ChatSession => {
    const latest = sessionsRef.current.find((s) => s.id === nextSession.id);
    if (!latest) return nextSession;
    const latestById = new Map(latest.messages.map((m) => [m.id, m]));
    return {
      ...nextSession,
      messages: nextSession.messages.map((m) => {
        if (m.savedSnippets && m.savedSnippets.length > 0) return m;
        const live = latestById.get(m.id);
        return live?.savedSnippets && live.savedSnippets.length > 0
          ? { ...m, savedSnippets: live.savedSnippets }
          : m;
      }),
    };
  };

  // Elapsed-time ticker so a slow cold start is visible instead of looking frozen.
  useEffect(() => {
    if (!isActivelyGenerating) {
      setWaitSeconds(0);
      return;
    }
    const id = setInterval(() => setWaitSeconds((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [isActivelyGenerating]);

  useEffect(() => {
    if (!onGeneratingChange) return;
    if (isActivelyGenerating) {
      onGeneratingChange({
        active: true,
        label: generationStatusLabel,
        waitSeconds,
        sessionId: streamingSessionId ?? activeSession?.id ?? null,
      });
    } else {
      onGeneratingChange(null);
    }
  }, [isActivelyGenerating, generationStatusLabel, waitSeconds, streamingSessionId, activeSession?.id, onGeneratingChange]);

  useEffect(() => {
    return () => {
      onGeneratingChange?.(null);
    };
  }, [onGeneratingChange]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [activeSession?.messages.length, streaming]);

  useEffect(() => {
    if (queuedPrompt) {
      setInput(queuedPrompt.prompt);
      setAttachments(queuedPrompt.attachments);
      setPendingActionKind(queuedPrompt.actionKind);
      onClearQueuedPrompt();
    }
  }, [queuedPrompt, onClearQueuedPrompt]);

  const toggleAttachmentPreview = (key: string) => {
    setExpandedAttachmentKeys((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  };

  const handleChatScroll = () => {
    if (scrollRafRef.current !== null || conversationTurns.length === 0) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const container = scrollContainerRef.current;
      if (!container) return;
      const containerTop = container.getBoundingClientRect().top;
      const threshold = containerTop + Math.min(220, container.clientHeight * 0.35);
      let current = conversationTurns[0].id;
      for (const turn of conversationTurns) {
        const el = messageRefs.current[turn.id];
        if (!el) continue;
        if (el.getBoundingClientRect().top <= threshold) {
          current = turn.id;
        } else {
          break;
        }
      }
      setActiveTurnId((prev) => (prev === current ? prev : current));
    });
  };

  const handleJumpToTurn = (messageId: string) => {
    setActiveTurnId(messageId);
    const el = messageRefs.current[messageId];
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    setHighlightedTurnId(messageId);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedTurnId((curr) => (curr === messageId ? null : curr));
      highlightTimerRef.current = null;
    }, 1500);
  };

  const scrollToLiveResponse = () => {
    const targetMsgId =
      streamingDraft?.msgId ??
      activeSession?.messages[activeSession.messages.length - 1]?.id ??
      null;
    const container = scrollContainerRef.current;
    if (scrollEndRef.current) {
      scrollEndRef.current.scrollIntoView({ behavior: 'smooth', block: 'end' });
    } else if (container) {
      container.scrollTop = container.scrollHeight;
    }
    if (targetMsgId) {
      setActiveTurnId(targetMsgId);
      setHighlightedTurnId(targetMsgId);
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = setTimeout(() => {
        setHighlightedTurnId((curr) => (curr === targetMsgId ? null : curr));
        highlightTimerRef.current = null;
      }, 1500);
    }
  };

  const handleViewLiveResponse = () => {
    if (streamingSessionId && activeSession && streamingSessionId !== activeSession.id) {
      pendingJumpToLiveRef.current = true;
      onSelectSession(streamingSessionId);
      return;
    }
    scrollToLiveResponse();
  };

  useEffect(() => {
    if (pendingJumpToLiveRef.current && (!streamingSessionId || activeSession?.id === streamingSessionId)) {
      pendingJumpToLiveRef.current = false;
      requestAnimationFrame(() => scrollToLiveResponse());
    }
  }, [activeSession?.id, streamingSessionId]);

  useEffect(() => {
    if (jumpToLiveNonce === 0) return;
    const raf = requestAnimationFrame(() => handleViewLiveResponse());
    return () => cancelAnimationFrame(raf);
  }, [jumpToLiveNonce]);

  const toggleAttachment = (ref: ChatAttachmentRef) => {
    setAttachments((prev) => {
      const same = (a: ChatAttachmentRef) =>
        a.kind === ref.kind && a.id === ref.id && a.startLine === ref.startLine && a.endLine === ref.endLine;
      const exists = prev.some(same);
      const next = exists ? prev.filter((a) => !same(a)) : [...prev, ref];
      if (!next.some((a) => a.kind === 'snippet')) {
        setPendingActionKind(undefined);
      }
      return next;
    });
  };

  const resolveContextBlocks = (refs: ChatAttachmentRef[]) => {
    const blocks: Array<{ title: string; kind: string; content: string }> = [];
    for (const ref of refs) {
      if (ref.kind === 'snippet') {
        const s = snippets.find((item) => item.id === ref.id);
        if (s) {
          blocks.push({
            title: `${s.title} (${s.language})`,
            kind: 'snippet',
            content: `\`\`\`${s.language}\n${s.code}\n\`\`\``,
          });
        }
      } else {
        const d = docs.find((item) => item.id === ref.id);
        if (d) {
          blocks.push({
            title: d.title,
            kind: 'documentation',
            content: d.content,
          });
        }
      }
    }
    return blocks;
  };

  // --- Project folder (workspace) -------------------------------------------------------------
  const embedding = useMemo(
    () => embeddingSettingFor(runtimeConfig),
    [runtimeConfig.kind, runtimeConfig.baseUrl, runtimeConfig.embeddingModel]
  );
  const wsState = useWorkspace(activeSession?.workspace, embedding);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [workspacePreview, setWorkspacePreview] = useState<WorkspacePreview | null>(null);
  const [excludedKeys, setExcludedKeys] = useState<Set<string>>(new Set());

  // @-mentions in the composer
  const mentionId = useId();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [caret, setCaret] = useState(0);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const [mentionRemote, setMentionRemote] = useState<{
    query: string;
    files: FileListItem[];
    dirs: string[];
    symbols: SymbolHit[];
  } | null>(null);
  const mention = useMemo(() => findMention(input, caret), [input, caret]);
  const mentionConn = wsState.conn;

  useEffect(() => {
    setMentionIndex(0);
  }, [mention?.query]);

  useEffect(() => {
    if (!mention) setDismissedAt(null);
  }, [mention]);

  useEffect(() => {
    const plan = mention ? mentionFetchPlan(mention.query) : null;
    if (!mention || !mentionConn || !plan || !plan.term) {
      setMentionRemote(null);
      setMentionLoading(false);
      return;
    }
    const query = mention.query;
    const ac = new AbortController();
    let alive = true;
    setMentionLoading(true);
    const t = setTimeout(() => {
      // "@symbol:foo" only asks for symbols matching "foo"; "@file:" / "@folder:" only for paths.
      Promise.all([
        plan.files ? mentionConn.files(plan.term, 6, ac.signal) : Promise.resolve({ files: [], dirs: [] as string[] }),
        plan.symbols ? mentionConn.symbols(plan.term, 4, ac.signal) : Promise.resolve([]),
      ])
        .then(([f, symbols]) => {
          if (alive) setMentionRemote({ query, files: f.files, dirs: f.dirs, symbols });
        })
        .catch(() => {
          if (alive) setMentionRemote({ query, files: [], dirs: [], symbols: [] });
        })
        .finally(() => {
          if (alive) setMentionLoading(false);
        });
    }, 120);
    return () => {
      alive = false;
      clearTimeout(t);
      ac.abort();
    };
  }, [mention?.query, mentionConn]);

  const mentionCandidates = useMemo<MentionCandidate[]>(() => {
    if (!mention) return [];
    const remote = mentionRemote && mentionRemote.query === mention.query ? mentionRemote : null;
    return buildMentionCandidates(mention.query, {
      workspace: Boolean(mentionConn && activeSession?.workspace),
      gitAvailable: wsState.info?.isGit,
      files: remote?.files,
      dirs: remote?.dirs,
      symbols: remote?.symbols,
      snippets,
      docs,
    });
  }, [mention, mentionRemote, mentionConn, activeSession?.workspace, wsState.info?.isGit, snippets, docs]);

  // Silent when nothing matches, so an "@word" in ordinary prose does not pop up an empty box.
  const mentionOpen =
    Boolean(mention) &&
    dismissedAt !== mention?.start &&
    !streaming &&
    !compacting &&
    (mentionCandidates.length > 0 || mentionLoading);

  const selectMention = (c: MentionCandidate) => {
    if (!mention) return;
    setAttachments((prev) =>
      prev.some(
        (a) =>
          a.kind === c.ref.kind &&
          a.id === c.ref.id &&
          a.startLine === c.ref.startLine &&
          a.endLine === c.ref.endLine
      )
        ? prev
        : [...prev, c.ref]
    );
    const next = removeMention(input, mention, caret);
    setInput(next.text);
    setCaret(next.caret);
    setWorkspacePreview(null);
    requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(next.caret, next.caret);
      }
    });
  };

  const knownWorkspacePaths = useMemo(
    () =>
      [...new Set(sessions.map((x) => x.workspace?.path).filter((p): p is string => Boolean(p && !isBrowserWorkspacePath(p))))],
    [sessions]
  );

  const persistWorkspace = (workspace: ChatWorkspace | undefined) => {
    if (!activeSession) return;
    void onUpdateSession({ ...activeSession, workspace, updatedAt: Date.now() }, { immediate: true });
  };

  const handleOpenWorkspace = async (rawPath: string) => {
    setOpening(true);
    setOpenError(null);
    try {
      const info = await new WorkspaceConnection(rawPath, embedding).open();
      saveLastWorkspacePath(info.rootPath);
      persistWorkspace({ path: info.rootPath, repoMap: true, autoRetrieve: true });
      setWorkspacePreview(null);
      setExcludedKeys(new Set());
    } catch (e) {
      setOpenError(e instanceof Error ? e.message : 'Could not open that folder.');
    } finally {
      setOpening(false);
    }
  };

  const handleBrowseServerFolder = async (initialDir?: string, signal?: AbortSignal): Promise<BrowseWorkspaceResult> => {
    setOpenError(null);
    try {
      return await browseServerWorkspace(initialDir, signal);
    } catch (e) {
      if (!signal?.aborted && !isAbortError(e)) {
        setOpenError(e instanceof Error ? e.message : 'Could not open the folder browser.');
      }
      return { supported: true, cancelled: true, path: null };
    }
  };

  const handleCancelBrowseServerFolder = async () => {
    setOpenError(null);
    await cancelServerWorkspaceBrowse();
  };

  const handlePickBrowserFolder = async () => {
    setOpening(true);
    setOpenError(null);
    try {
      const picked = await pickBrowserWorkspaceDirectory();
      const info = await new BrowserWorkspaceConnection(picked.root, embedding).open();
      persistWorkspace({ path: info.rootPath, name: info.name, repoMap: true, autoRetrieve: true });
      setWorkspacePreview(null);
      setExcludedKeys(new Set());
    } catch (e) {
      if (e && typeof e === 'object' && (e as { name?: string }).name === 'AbortError') return;
      setOpenError(e instanceof Error ? e.message : 'Could not open that browser folder.');
    } finally {
      setOpening(false);
    }
  };

  const handlePickBrowserFiles = async (files: FileList) => {
    setOpening(true);
    setOpenError(null);
    try {
      const picked = registerBrowserFileSnapshot(files);
      const info = await new BrowserWorkspaceConnection(picked.root, embedding).open();
      persistWorkspace({ path: info.rootPath, name: info.name, repoMap: true, autoRetrieve: true });
      setWorkspacePreview(null);
      setExcludedKeys(new Set());
    } catch (e) {
      if (e && typeof e === 'object' && (e as { name?: string }).name === 'AbortError') return;
      setOpenError(e instanceof Error ? e.message : 'Could not open that browser folder.');
    } finally {
      setOpening(false);
    }
  };

  const handleCloseWorkspace = () => {
    if (activeSession?.workspace?.path && isBrowserWorkspacePath(activeSession.workspace.path)) {
      void new BrowserWorkspaceConnection(activeSession.workspace.path, embedding).close().catch(() => {});
    }
    persistWorkspace(undefined);
    setWorkspacePreview(null);
    setExcludedKeys(new Set());
    setAttachments((prev) => prev.filter((a) => a.kind === 'snippet' || a.kind === 'doc'));
  };

  const handleToggleWorkspace = (key: 'repoMap' | 'autoRetrieve', value: boolean) => {
    if (!activeSession?.workspace) return;
    persistWorkspace({ ...activeSession.workspace, [key]: value });
    setWorkspacePreview(null);
  };

  // Retrieval and outline sizes follow the prompt budget: a small window gets less, not a truncated mess.
  const workspaceBudget = (inputBudget: number) => ({
    retrieveK: inputBudget < 3000 ? 3 : 6,
    mapTokens: Math.min(900, Math.floor(inputBudget * 0.2)),
  });

  const handlePreviewWorkspace = async () => {
    if (!wsState.conn || !activeSession?.workspace) return;
    setPreviewing(true);
    try {
      const question = input.trim();
      const g = await gatherWorkspaceContext({
        conn: wsState.conn,
        workspace: activeSession.workspace,
        question,
        refs: attachments,
        ...workspaceBudget(inputBudgetTokens(promptBudget)),
      });
      setWorkspacePreview({ query: question, gathered: g });
    } catch (e) {
      if (!isAbortError(e)) setStreamError(e instanceof Error ? e.message : 'Could not preview project context.');
    } finally {
      setPreviewing(false);
    }
  };

  // Edit mode: the reply is read as SEARCH/REPLACE blocks to review, not as code to save wholesale.
  const editMode = pendingActionKind === 'edit' && attachments.some((a) => a.kind === 'snippet');

  const promptBudget = useMemo(
    () => ({
      contextTokens: runtimeConfig.contextTokens,
      reserveForReply: runtimeConfig.maxTokens + thinkingHeadroom(runtimeConfig),
    }),
    [runtimeConfig]
  );

  // Live estimate of what the next request would use (typed text is deferred to keep typing smooth).
  const deferredInput = useDeferredValue(input);
  const livePreview = useMemo(() => {
    if (!activeSession) return null;
    const draftMessage: ChatMessage = { id: 'draft', role: 'user', content: deferredInput, createdAt: 0 };
    return buildChatMessages(
      withModelName(runtimeConfig.systemPrompt, runtimeConfig.selectedModel),
      [...activeSession.messages, draftMessage],
      editMode ? [EDIT_INSTRUCTION_BLOCK, ...resolveContextBlocks(attachments)] : resolveContextBlocks(attachments),
      promptBudget,
      { summary: activeSession.summary, calibration: getCalibration(runtimeConfig.selectedModel) }
    ).usage;
  }, [activeSession, deferredInput, attachments, editMode, runtimeConfig, promptBudget, snippets, docs]);

  const meterUsage = useMemo(() => {
    if (!livePreview || !workspacePreview) return livePreview;
    const extra = workspacePreview.gathered.use.items
      .filter((i) => !(i.via === 'retrieved' && excludedKeys.has(i.label)))
      .reduce((n, i) => n + i.tokens, 0);
    return {
      ...livePreview,
      totalTokens: livePreview.totalTokens + extra,
      contextTokens: livePreview.contextTokens + extra,
    };
  }, [livePreview, workspacePreview, excludedKeys]);

  const lastStats = useMemo(() => {
    const msgs = activeSession?.messages ?? [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      if (msgs[i].stats) return msgs[i].stats;
    }
    return undefined;
  }, [activeSession]);

  const persistSummary = (summary: ChatSession['summary']) => {
    if (!activeSession) return;
    void onUpdateSession({ ...activeSession, summary, updatedAt: Date.now() }, { immediate: true });
  };

  const handleSaveSummary = (text: string) => {
    if (!activeSession?.summary || !text.trim()) return;
    persistSummary({ ...activeSession.summary, text: text.trim(), edited: true, updatedAt: Date.now() });
  };

  const handleCompactNow = async () => {
    if (!activeSession || streaming || compacting) return;
    const calibration = getCalibration(runtimeConfig.selectedModel);
    const plan = planCompaction(
      activeSession.messages,
      activeSession.summary,
      inputBudgetTokens(promptBudget),
      calibration.scale,
      { force: true }
    );
    if (!plan) {
      setStreamError('Nothing to condense yet: keep chatting and try again once there are a few turns.');
      return;
    }
    setStreamError(null);
    const controller = new AbortController();
    abortRef.current = controller;
    setCompacting(true);
    try {
      const text = await compactConversation({
        config: runtimeConfig,
        previous: activeSession.summary,
        messages: plan.fold,
        signal: controller.signal,
        transportHint: probe.transport,
        calibrationScale: calibration.scale,
      });
      persistSummary({
        text,
        coversUpToMessageId: plan.coversUpToMessageId,
        updatedAt: Date.now(),
        model: runtimeConfig.selectedModel,
      });
    } catch (err) {
      if (!isAbortError(err)) {
        setStreamError(`Could not condense the chat: ${err instanceof Error ? err.message : 'unknown error'}`);
      }
    } finally {
      abortRef.current = null;
      setCompacting(false);
    }
  };

  // --- Edit proposals -------------------------------------------------------------------------

  const precedingUserOf = (msgId: string): ChatMessage | undefined => {
    const msgs = activeSession?.messages ?? [];
    for (let k = msgs.findIndex((m) => m.id === msgId) - 1; k >= 0; k--) {
      if (msgs[k].role === 'user') return msgs[k];
    }
    return undefined;
  };

  const updateEditTarget = async (msgId: string, targetIndex: number, patch: Partial<EditTarget>) => {
    if (!activeSession) return;
    await onUpdateSession(
      {
        ...activeSession,
        messages: activeSession.messages.map((m) =>
          m.id === msgId && m.edits
            ? { ...m, edits: { ...m.edits, targets: m.edits.targets.map((t, i) => (i === targetIndex ? { ...t, ...patch } : t)) } }
            : m
        ),
        updatedAt: Date.now(),
      },
      { immediate: true }
    );
  };

  const handleApplyEdit = async (msg: ChatMessage, targetIndex: number, args: ApplyEditArgs) => {
    const target = msg.edits?.targets[targetIndex];
    const snippet = target && snippets.find((s) => s.id === target.snippetId);
    if (!target || !snippet || !onApplyEditToSnippet) return;
    const res = await onApplyEditToSnippet(target.snippetId, args.newCode, args.expectedHash);
    if (!res.ok) {
      setStreamError(res.reason);
      return;
    }
    setStreamError(null);
    await updateEditTarget(msg.id, targetIndex, {
      state: 'applied',
      acceptedHunkIds: args.acceptedHunkIds,
      preImage: snippet.code,
      postHash: hashText(args.newCode),
      resolvedAt: Date.now(),
    });
  };

  const handleSaveEditVersion = async (msg: ChatMessage, targetIndex: number, args: SaveVersionArgs) => {
    const target = msg.edits?.targets[targetIndex];
    if (!target || !onSaveEditAsVersion) return;
    const ref = await onSaveEditAsVersion({
      parentSnippetId: target.snippetId,
      newCode: args.newCode,
      prompt: precedingUserOf(msg.id)?.content ?? '',
      model: msg.model,
    });
    if (!ref) {
      setStreamError('Could not save the new version: the original snippet no longer exists.');
      return;
    }
    setStreamError(null);
    await updateEditTarget(msg.id, targetIndex, {
      state: 'saved',
      acceptedHunkIds: args.acceptedHunkIds,
      resultSnippetId: ref.id,
      resolvedAt: Date.now(),
    });
  };

  const handleUndoEdit = async (msg: ChatMessage, targetIndex: number) => {
    const target = msg.edits?.targets[targetIndex];
    const snippet = target && snippets.find((s) => s.id === target.snippetId);
    if (!target || !snippet || !onApplyEditToSnippet || target.preImage === undefined || !target.postHash) return;
    if (hashText(snippet.code) !== target.postHash) {
      setStreamError('Cannot undo: the snippet was changed after this edit.');
      return;
    }
    const res = await onApplyEditToSnippet(target.snippetId, target.preImage, target.postHash);
    if (!res.ok) {
      setStreamError(res.reason);
      return;
    }
    setStreamError(null);
    await updateEditTarget(msg.id, targetIndex, {
      state: 'pending',
      acceptedHunkIds: undefined,
      preImage: undefined,
      postHash: undefined,
      resolvedAt: undefined,
    });
  };

  const handleRepairClick = (msg: ChatMessage) => {
    if (!msg.edits) return;
    const refs = (precedingUserOf(msg.id)?.attachments ?? []).filter((a) => a.kind === 'snippet');
    const current = refs.map((r) => snippets.find((s) => s.id === r.id)).filter((s): s is CodeSnippet => Boolean(s));
    const prompt = repairPromptFor(msg.edits, current);
    if (prompt) setPendingRepair({ prompt, attachments: refs, attempt: msg.edits.attempt + 1 });
  };

  useEffect(() => {
    if (!pendingRepair || streaming || compacting) return;
    const repair = pendingRepair;
    setPendingRepair(null);
    void handleSend(repair.prompt, { attachments: repair.attachments, actionKind: 'edit', attempt: repair.attempt });
    // handleSend is recreated every render; the latest one is used when this effect fires.
  }, [pendingRepair, streaming, compacting]);

  const handleDeleteCurrentSession = async () => {
    if (!activeSession || sessions.length <= 1) return;
    const accepted = await confirm({
      title: 'Delete Coding Session',
      message: `Delete "${activeSession.title}" and its local message history?`,
      confirmLabel: 'Delete Chat',
      destructive: true,
    });
    if (!accepted) return;
    await onDeleteSession(activeSession.id);
  };

  const handleSend = async (
    customPrompt?: string,
    opts?: { attachments?: ChatAttachmentRef[]; actionKind?: SnippetActionKind; attempt?: number }
  ) => {
    const text = (customPrompt ?? input).trim();
    if (!text || !activeSession || streaming || compacting) return;

    setStreamError(null);
    setContextTrimmed(false);
    const now = Date.now();
    const usedAttachments = [...(opts?.attachments ?? attachments)];
    const primarySnippetAttachment = usedAttachments.find((a) => a.kind === 'snippet');
    const resolvedActionKind = primarySnippetAttachment
      ? inferActionKindFromPrompt(text, opts?.actionKind ?? pendingActionKind)
      : undefined;
    const isEditTurn = resolvedActionKind === 'edit';
    const editAttempt = opts?.attempt ?? 0;

    const userMsg: ChatMessage = {
      id: `msg-${crypto.randomUUID()}`,
      role: 'user',
      content: text,
      createdAt: now,
      attachments: usedAttachments.length > 0 ? usedAttachments : undefined,
      actionKind: resolvedActionKind,
    };

    const assistantMsgId = `msg-${crypto.randomUUID()}`;
    const assistantMsg: ChatMessage = {
      id: assistantMsgId,
      role: 'assistant',
      content: '',
      model: runtimeConfig.selectedModel,
      createdAt: now + 1,
    };

    const shouldAutoName =
      !activeSession.titleLocked &&
      (activeSession.messages.length <= 1 || isDefaultSessionTitle(activeSession.title));
    const nextTitle = shouldAutoName
      ? deriveSessionTitle({
          prompt: text,
          attachments: usedAttachments,
          actionKind: resolvedActionKind,
        })
      : activeSession.title;

    const historyWithUser = [...activeSession.messages, userMsg];
    const baseSession: ChatSession = {
      ...activeSession,
      title: nextTitle,
      messages: [...historyWithUser, assistantMsg],
      updatedAt: now,
    };

    const controller = new AbortController();
    abortRef.current = controller;
    latestDraftRef.current = '';
    latestThinkingRef.current = '';
    setStreamingSessionId(activeSession.id);
    setStreamingDraft({ msgId: assistantMsgId, text: '' });
    setThinkingText('');
    setModelLoaded(false);
    setStreaming(true);
    const startedAt = performance.now();

    // Persist the user message once up front; stream tokens in-memory to avoid IDB/AES thrashing.
    await onUpdateSession(baseSession, { immediate: true });
    if (!customPrompt) setInput('');
    // An automatic follow-up must not wipe what the user is composing meanwhile.
    if (!opts?.attachments) {
      setAttachments([]);
      setPendingActionKind(undefined);
      setWorkspacePreview(null);
      setExcludedKeys(new Set());
    }
    setShowAttachDrawer(false);
    const statsBox: { current?: GenerationStats } = {};
    // Session as last persisted; later saves build on it so the stored context/summary are never lost.
    let workingSession = baseSession;

    try {
      const calibration = getCalibration(runtimeConfig.selectedModel);
      let summary = activeSession.summary;

      // Once the chat outgrows its history budget, fold the oldest turns into the summary note
      // (best effort: on failure we simply continue and the builder drops what does not fit).
      if (runtimeConfig.autoCompact !== false) {
        const plan = planCompaction(
          activeSession.messages,
          summary,
          inputBudgetTokens(promptBudget),
          calibration.scale
        );
        if (plan) {
          setCompacting(true);
          try {
            const text = await compactConversation({
              config: runtimeConfig,
              previous: summary,
              messages: plan.fold,
              signal: controller.signal,
              transportHint: probe.transport,
              calibrationScale: calibration.scale,
            });
            summary = {
              text,
              coversUpToMessageId: plan.coversUpToMessageId,
              updatedAt: Date.now(),
              model: runtimeConfig.selectedModel,
            };
          } catch (compactErr) {
            if (isAbortError(compactErr)) throw compactErr;
          } finally {
            setCompacting(false);
          }
        }
      }

      // Project material: @-mentioned files/folders/git output, auto-search hits, and the outline.
      let gathered: GatheredContext | null = null;
      const wsConfig = activeSession.workspace;
      if (wsConfig && wsState.conn) {
        setGathering(true);
        try {
          gathered = await gatherWorkspaceContext({
            conn: wsState.conn,
            workspace: wsConfig,
            question: text,
            refs: usedAttachments,
            ...workspaceBudget(inputBudgetTokens(promptBudget)),
            excludeKeys: workspacePreview && workspacePreview.query === text ? excludedKeys : undefined,
            signal: controller.signal,
          });
          if (gathered.warnings.length > 0) {
            const errorsOnly = gathered.warnings.filter((w) => !w.startsWith('Redacted '));
            if (errorsOnly.length > 0) setStreamError(errorsOnly.join(' '));
          }
        } finally {
          setGathering(false);
        }
      } else if (usedAttachments.some((a) => a.kind === 'file' || a.kind === 'folder' || a.kind === 'symbol' || a.kind === 'git')) {
        setStreamError('Project files were mentioned, but no project folder is connected to this chat, so they were not included.');
      }

      const built = buildChatMessages(
        withModelName(runtimeConfig.systemPrompt, runtimeConfig.selectedModel),
        historyWithUser,
        assembleContextBlocks({
          edit: isEditTurn ? EDIT_INSTRUCTION_BLOCK : null,
          vault: resolveContextBlocks(usedAttachments),
          gathered,
        }),
        promptBudget,
        { summary, calibration }
      );
      if (built.truncated) {
        setContextTrimmed(true);
      }

      // Remember exactly what was sent with this message so later turns replay it identically.
      workingSession = {
        ...baseSession,
        summary,
        messages: baseSession.messages.map((m) =>
          m.id === userMsg.id
            ? {
                ...m,
                sentContext: built.sentContext || undefined,
                workspaceContext: gathered && gathered.use.items.length > 0 ? gathered.use : undefined,
              }
            : m
        ),
      };
      await onUpdateSession(workingSession, { immediate: true });

      const finalText = await streamLocalChat({
        // Exact quoting matters more than variety when proposing SEARCH/REPLACE edits.
        config: isEditTurn
          ? { ...runtimeConfig, temperature: Math.min(runtimeConfig.temperature, 0.2) }
          : runtimeConfig,
        messages: built.messages,
        transportHint: probe.transport,
        signal: controller.signal,
        onStats: (stats) => {
          statsBox.current = stats;
        },
        onFirstByte: () => setModelLoaded(true),
        onThinking: (t) => {
          latestThinkingRef.current = t;
          setThinkingText(t);
        },
        onToken: (partial) => {
          latestDraftRef.current = partial;
          setStreamingDraft({ msgId: assistantMsgId, text: partial });
        },
      });

      const elapsed = Math.round(performance.now() - startedAt);
      const savedThinking = latestThinkingRef.current.trim() || undefined;
      const measured = statsBox.current;
      if (measured) {
        // Teach the estimator how this model really tokenises (prompt-side cache hits are ignored).
        if (measured.promptTokens) {
          recordCalibrationSample(runtimeConfig.selectedModel, {
            estimatedTokens: estimateMessagesTokens(built.messages, 1),
            observedTokens: measured.promptTokens,
            promptSide: true,
          });
        }
        if (measured.completionTokens) {
          recordCalibrationSample(runtimeConfig.selectedModel, {
            estimatedTokens: estimateTokens(`${finalText}\n${latestThinkingRef.current}`, 1),
            observedTokens: measured.completionTokens,
          });
        }
      }
      const editSnippets = usedAttachments
        .filter((a) => a.kind === 'snippet')
        .map((a) => snippets.find((s) => s.id === a.id))
        .filter((s): s is CodeSnippet => Boolean(s));
      const editProposal =
        isEditTurn && finalText.trim()
          ? buildProposalFromReply({ reply: finalText, snippets: editSnippets, attempt: editAttempt })
          : null;
      // An edit reply with no SEARCH/REPLACE blocks (plain code) falls back to saving it as a version.
      const autoSave = isEditTurn ? !editProposal : shouldAutoSaveChildSnippets(resolvedActionKind || 'chat');
      const savedSnippets =
        primarySnippetAttachment &&
        finalText.trim() &&
        autoSave
          ? await onSaveGeneratedSnippets({
              parentSnippetId: primarySnippetAttachment.id,
              actionKind: resolvedActionKind || 'chat',
              prompt: text,
              model: runtimeConfig.selectedModel,
              assistantMarkdown: finalText,
            })
          : [];

      const completedSession: ChatSession = mergePreservedSavedSnippets({
        ...workingSession,
        messages: workingSession.messages.map((m) =>
          m.id === assistantMsgId
            ? {
                ...m,
                content: finalText || 'Empty response returned by local model.',
                thinking: savedThinking,
                durationMs: elapsed,
                stats: measured,
                edits: editProposal ?? undefined,
                savedSnippets: savedSnippets.length > 0 ? savedSnippets : undefined,
              }
            : m
        ),
        updatedAt: Date.now(),
      });
      await onUpdateSession(completedSession, { immediate: true });

      // Blocks that did not match (or a cut-off reply): ask once, automatically, for just those blocks.
      if (editProposal && editAttempt < MAX_AUTO_REPAIRS) {
        const repair = repairPromptFor(editProposal, editSnippets);
        if (repair) {
          setPendingRepair({
            prompt: repair,
            attachments: usedAttachments.filter((a) => a.kind === 'snippet'),
            attempt: editAttempt + 1,
          });
        }
      }
    } catch (err) {
      const isAbort =
        Boolean(err && typeof err === 'object' && 'name' in err && (err as { name?: string }).name === 'AbortError');
      const partial = latestDraftRef.current.trim();
      const savedThinking = latestThinkingRef.current.trim() || undefined;
      if (isAbort) {
        const stoppedSession: ChatSession = {
          ...workingSession,
          messages: partial
            ? workingSession.messages.map((m) =>
                m.id === assistantMsgId ? { ...m, content: partial, thinking: savedThinking } : m
              )
            : workingSession.messages.filter((m) => m.id !== assistantMsgId),
          updatedAt: Date.now(),
        };
        await onUpdateSession(stoppedSession, { immediate: true });
      } else {
        const message =
          err instanceof Error
            ? err.message
            : 'Unable to reach local model runtime.';
        setStreamError(message);
        const cleanedSession: ChatSession = {
          ...workingSession,
          messages: partial
            ? workingSession.messages.map((m) =>
                m.id === assistantMsgId ? { ...m, content: partial, thinking: savedThinking } : m
              )
            : workingSession.messages.filter((m) => m.id !== assistantMsgId),
          updatedAt: Date.now(),
        };
        await onUpdateSession(cleanedSession, { immediate: true });
      }
    } finally {
      abortRef.current = null;
      latestDraftRef.current = '';
      latestThinkingRef.current = '';
      setStreamingDraft(null);
      setStreamingSessionId(null);
      setThinkingText('');
      setModelLoaded(false);
      setCompacting(false);
      setGathering(false);
      setStreaming(false);
    }
  };

  const handleSelectMessageVersion = async (msgId: string, nextIndex: number) => {
    if (!activeSession || streaming || compacting) return;
    const updatedSession: ChatSession = {
      ...activeSession,
      messages: activeSession.messages.map((m) =>
        m.id === msgId ? selectMessageVersion(m, nextIndex) : m
      ),
      updatedAt: Date.now(),
    };
    await onUpdateSession(updatedSession, { immediate: true });
  };

  const handleRetryTurn = async (userMsgIndex: number, existingAssistantMsgId?: string) => {
    if (!activeSession || streaming || compacting) return;
    const userMsg = activeSession.messages[userMsgIndex];
    if (!userMsg || userMsg.role !== 'user') return;

    const text = userMsg.content.trim();
    if (!text) return;

    setStreamError(null);
    setContextTrimmed(false);
    const now = Date.now();
    const usedAttachments = userMsg.attachments ?? [];
    const primarySnippetAttachment = usedAttachments.find((a) => a.kind === 'snippet');
    const resolvedActionKind = primarySnippetAttachment
      ? inferActionKindFromPrompt(text, userMsg.actionKind)
      : undefined;
    const isEditTurn = resolvedActionKind === 'edit';

    const existingAssistant = existingAssistantMsgId
      ? activeSession.messages.find((m) => m.id === existingAssistantMsgId)
      : undefined;
    const assistantMsgId = existingAssistant ? existingAssistant.id : `msg-${crypto.randomUUID()}`;
    const insertedPlaceholder = !existingAssistant;

    const historyUpToUser = activeSession.messages.slice(0, userMsgIndex + 1);
    const baseMessages = insertedPlaceholder
      ? [
          ...activeSession.messages.slice(0, userMsgIndex + 1),
          {
            id: assistantMsgId,
            role: 'assistant' as const,
            content: '',
            model: runtimeConfig.selectedModel,
            createdAt: now,
          },
          ...activeSession.messages.slice(userMsgIndex + 1),
        ]
      : activeSession.messages;

    const baseSession: ChatSession = {
      ...activeSession,
      messages: baseMessages,
      updatedAt: now,
    };

    const controller = new AbortController();
    abortRef.current = controller;
    latestDraftRef.current = '';
    latestThinkingRef.current = '';
    setStreamingSessionId(activeSession.id);
    setStreamingDraft({ msgId: assistantMsgId, text: '' });
    setThinkingText('');
    setModelLoaded(false);
    setStreaming(true);
    const startedAt = performance.now();

    if (insertedPlaceholder) {
      await onUpdateSession(baseSession, { immediate: true });
    }
    const statsBox: { current?: GenerationStats } = {};
    let workingSession = baseSession;

    try {
      const calibration = getCalibration(runtimeConfig.selectedModel);
      let summary = activeSession.summary;

      if (runtimeConfig.autoCompact !== false) {
        const priorMessages = activeSession.messages.slice(0, userMsgIndex);
        const plan = planCompaction(
          priorMessages,
          summary,
          inputBudgetTokens(promptBudget),
          calibration.scale
        );
        if (plan) {
          setCompacting(true);
          try {
            const summaryText = await compactConversation({
              config: runtimeConfig,
              previous: summary,
              messages: plan.fold,
              signal: controller.signal,
              transportHint: probe.transport,
              calibrationScale: calibration.scale,
            });
            summary = {
              text: summaryText,
              coversUpToMessageId: plan.coversUpToMessageId,
              updatedAt: Date.now(),
              model: runtimeConfig.selectedModel,
            };
          } catch (compactErr) {
            if (isAbortError(compactErr)) throw compactErr;
          } finally {
            setCompacting(false);
          }
        }
      }

      let gathered: GatheredContext | null = null;
      const wsConfig = activeSession.workspace;
      if (wsConfig && wsState.conn && !userMsg.sentContext) {
        setGathering(true);
        try {
          gathered = await gatherWorkspaceContext({
            conn: wsState.conn,
            workspace: wsConfig,
            question: text,
            refs: usedAttachments,
            ...workspaceBudget(inputBudgetTokens(promptBudget)),
            signal: controller.signal,
          });
          if (gathered.warnings.length > 0) {
            const errorsOnly = gathered.warnings.filter((w) => !w.startsWith('Redacted '));
            if (errorsOnly.length > 0) setStreamError(errorsOnly.join(' '));
          }
        } finally {
          setGathering(false);
        }
      }

      const freshVaultContext = resolveContextBlocks(usedAttachments);
      const contextBlocks =
        userMsg.sentContext && freshVaultContext.length === 0 && !gathered
          ? [{ kind: 'context', title: 'Previously attached context', content: userMsg.sentContext }]
          : assembleContextBlocks({
              edit: isEditTurn ? EDIT_INSTRUCTION_BLOCK : null,
              vault: freshVaultContext,
              gathered,
            });

      const built = buildChatMessages(
        withModelName(runtimeConfig.systemPrompt, runtimeConfig.selectedModel),
        historyUpToUser,
        contextBlocks,
        promptBudget,
        { summary, calibration }
      );
      if (built.truncated) {
        setContextTrimmed(true);
      }

      if (!userMsg.sentContext && (built.sentContext || (gathered && gathered.use.items.length > 0))) {
        workingSession = {
          ...baseSession,
          summary,
          messages: baseSession.messages.map((m) =>
            m.id === userMsg.id
              ? {
                  ...m,
                  sentContext: built.sentContext || undefined,
                  workspaceContext:
                    gathered && gathered.use.items.length > 0 ? gathered.use : m.workspaceContext,
                }
              : m
          ),
        };
        await onUpdateSession(workingSession, { immediate: true });
      }

      const finalText = await streamLocalChat({
        config: isEditTurn
          ? { ...runtimeConfig, temperature: Math.min(runtimeConfig.temperature, 0.2) }
          : runtimeConfig,
        messages: built.messages,
        transportHint: probe.transport,
        signal: controller.signal,
        onStats: (stats) => {
          statsBox.current = stats;
        },
        onFirstByte: () => setModelLoaded(true),
        onThinking: (t) => {
          latestThinkingRef.current = t;
          setThinkingText(t);
        },
        onToken: (partial) => {
          latestDraftRef.current = partial;
          setStreamingDraft({ msgId: assistantMsgId, text: partial });
        },
      });

      const elapsed = Math.round(performance.now() - startedAt);
      const savedThinking = latestThinkingRef.current.trim() || undefined;
      const measured = statsBox.current;
      if (measured) {
        if (measured.promptTokens) {
          recordCalibrationSample(runtimeConfig.selectedModel, {
            estimatedTokens: estimateMessagesTokens(built.messages, 1),
            observedTokens: measured.promptTokens,
            promptSide: true,
          });
        }
        if (measured.completionTokens) {
          recordCalibrationSample(runtimeConfig.selectedModel, {
            estimatedTokens: estimateTokens(`${finalText}\n${latestThinkingRef.current}`, 1),
            observedTokens: measured.completionTokens,
          });
        }
      }

      const editSnippets = usedAttachments
        .filter((a) => a.kind === 'snippet')
        .map((a) => snippets.find((s) => s.id === a.id))
        .filter((s): s is CodeSnippet => Boolean(s));
      const editProposal =
        isEditTurn && finalText.trim()
          ? buildProposalFromReply({ reply: finalText, snippets: editSnippets, attempt: 0 })
          : null;
      const autoSave = isEditTurn ? !editProposal : shouldAutoSaveChildSnippets(resolvedActionKind || 'chat');
      const savedSnippets =
        primarySnippetAttachment && finalText.trim() && autoSave
          ? await onSaveGeneratedSnippets({
              parentSnippetId: primarySnippetAttachment.id,
              actionKind: resolvedActionKind || 'chat',
              prompt: text,
              model: runtimeConfig.selectedModel,
              assistantMarkdown: finalText,
            })
          : [];

      const nextVersion = {
        content: finalText || 'Empty response returned by local model.',
        thinking: savedThinking,
        model: runtimeConfig.selectedModel,
        createdAt: Date.now(),
        durationMs: elapsed,
        stats: measured,
        edits: editProposal ?? undefined,
        savedSnippets: savedSnippets.length > 0 ? savedSnippets : undefined,
      };

      const completedSession: ChatSession = mergePreservedSavedSnippets({
        ...workingSession,
        messages: workingSession.messages.map((m) =>
          m.id === assistantMsgId ? appendMessageVersion(m, nextVersion) : m
        ),
        updatedAt: Date.now(),
      });
      await onUpdateSession(completedSession, { immediate: true });
    } catch (err) {
      const isAbort = isAbortError(err);
      const partial = latestDraftRef.current.trim();
      const savedThinking = latestThinkingRef.current.trim() || undefined;
      if (!isAbort) {
        const message =
          err instanceof Error
            ? err.message
            : 'Unable to reach local model runtime.';
        setStreamError(message);
      }

      if (partial) {
        const partialVersion = {
          content: partial,
          thinking: savedThinking,
          model: runtimeConfig.selectedModel,
          createdAt: Date.now(),
        };
        const savedSession: ChatSession = {
          ...workingSession,
          messages: workingSession.messages.map((m) =>
            m.id === assistantMsgId ? appendMessageVersion(m, partialVersion) : m
          ),
          updatedAt: Date.now(),
        };
        await onUpdateSession(savedSession, { immediate: true });
      } else if (insertedPlaceholder) {
        // Remove the empty placeholder so the unanswered user message stays ready to retry again.
        const cleanedSession: ChatSession = {
          ...workingSession,
          messages: workingSession.messages.filter((m) => m.id !== assistantMsgId),
          updatedAt: Date.now(),
        };
        await onUpdateSession(cleanedSession, { immediate: true });
      }
      // When regenerating an existing answered message fails with no output, keep prior versions untouched.
    } finally {
      abortRef.current = null;
      latestDraftRef.current = '';
      latestThinkingRef.current = '';
      setStreamingDraft(null);
      setStreamingSessionId(null);
      setThinkingText('');
      setModelLoaded(false);
      setCompacting(false);
      setGathering(false);
      setStreaming(false);
    }
  };

  const handleStop = () => {
    abortRef.current?.abort();
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-slate-50 dark:bg-[#0B1120]">
      {/* Runtime Status & Session Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-white px-4 py-2.5 dark:border-slate-800 dark:bg-slate-900/70">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 text-xs">
            <Cpu
              className={`h-4 w-4 shrink-0 ${
                probe.connected
                  ? 'text-teal-600 dark:text-teal-400'
                  : 'text-amber-600 dark:text-amber-400'
              }`}
            />
            <span className="font-mono font-medium text-slate-900 dark:text-slate-100">
              {runtimeConfig.selectedModel}
            </span>
            <span aria-hidden="true" className="text-slate-400">
              ·
            </span>
            <span
              className={
                probe.connected
                  ? 'font-medium text-teal-700 dark:text-teal-400'
                  : 'text-slate-500 dark:text-slate-400'
              }
            >
              {probe.connected
                ? `Local ${runtimeConfig.kind === 'ollama' ? 'Ollama' : 'Server'} Connected`
                : 'Local Runtime Offline'}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {activeSession && isRenamingSession ? (
            <div className="inline-flex min-h-[36px] items-center overflow-hidden rounded-lg border border-teal-600/60 bg-white focus-within:ring-2 focus-within:ring-teal-500/30 dark:bg-slate-950">
              <input
                type="text"
                value={renameDraft}
                onChange={(e) => setRenameDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void commitRenameSession();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    cancelRenameSession();
                  }
                }}
                aria-label="Rename chat session"
                maxLength={80}
                autoFocus
                className="h-[34px] w-40 bg-transparent px-2.5 text-xs text-slate-900 outline-none sm:w-48 dark:text-slate-100"
              />
              <button
                type="button"
                onClick={() => void commitRenameSession()}
                aria-label="Save chat name"
                title="Save session name"
                className="flex h-[34px] w-8 shrink-0 items-center justify-center border-l border-slate-200/80 text-teal-700 transition-colors hover:bg-teal-500/15 dark:border-slate-800 dark:text-teal-300"
              >
                <Check className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={cancelRenameSession}
                aria-label="Cancel rename"
                title="Cancel rename"
                className="flex h-[34px] w-8 shrink-0 items-center justify-center border-l border-slate-200/80 text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-800 dark:border-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-200"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ) : (
            activeSession && (
              <div className="inline-flex min-h-[36px] items-center overflow-hidden rounded-lg border border-slate-200 bg-slate-50 focus-within:border-teal-600/60 dark:border-slate-800 dark:bg-slate-950">
                <select
                  aria-label="Select chat session"
                  value={activeSession.id}
                  onChange={(e) => onSelectSession(e.target.value)}
                  className="h-[34px] max-w-[165px] truncate bg-transparent pl-2.5 pr-1 text-xs text-slate-800 outline-none dark:text-slate-200"
                >
                  {sessions.map((s) => (
                    <option
                      key={s.id}
                      value={s.id}
                      className="bg-white text-slate-900 dark:bg-slate-900 dark:text-slate-100"
                    >
                      {s.title}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={startRenameSession}
                  aria-label="Rename current chat"
                  title="Rename current chat session"
                  className="flex h-[34px] w-7 shrink-0 items-center justify-center border-l border-slate-200/80 text-slate-400 transition-colors hover:bg-slate-200/60 hover:text-teal-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500 dark:border-slate-800/80 dark:text-slate-500 dark:hover:bg-slate-800/70 dark:hover:text-teal-300"
                >
                  <Pencil className="h-3 w-3" />
                </button>
              </div>
            )
          )}

          <div className="relative inline-flex">
            <button
              type="button"
              onClick={onCreateSession}
              aria-label="New coding chat"
              aria-describedby="new-coding-chat-tooltip"
              title="New coding chat — Start a fresh conversation thread with the local model while keeping your existing chats saved."
              className="peer flex min-h-[36px] min-w-[36px] cursor-pointer items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 transition-colors hover:border-teal-500/50 hover:bg-teal-50/70 hover:text-teal-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300 dark:hover:border-teal-500/40 dark:hover:bg-teal-950/40 dark:hover:text-teal-300"
            >
              <MessageSquarePlus className="h-4 w-4" />
            </button>
            <div
              id="new-coding-chat-tooltip"
              role="tooltip"
              className={`pointer-events-none invisible absolute top-full z-30 mt-2 w-56 max-w-[calc(100vw-2rem)] rounded-xl border border-slate-700/80 bg-slate-900/95 px-3 py-2 text-left text-[11px] leading-snug text-slate-100 opacity-0 shadow-xl backdrop-blur-md transition-opacity duration-150 peer-hover:visible peer-hover:opacity-100 peer-focus-visible:visible peer-focus-visible:opacity-100 sm:right-auto sm:left-1/2 sm:-translate-x-1/2 dark:border-slate-600/80 dark:bg-slate-950/95 ${
                sessions.length > 1 ? 'right-0' : 'left-0'
              }`}
            >
              <div className="font-semibold text-white">New coding chat</div>
              <p className="mt-0.5 text-slate-300">
                Start a fresh conversation thread with the local model while keeping your existing chats saved.
              </p>
            </div>
          </div>

          {sessions.length > 1 && activeSession && (
            <button
              type="button"
              onClick={handleDeleteCurrentSession}
              aria-label="Delete current chat"
              title="Delete current chat session"
              className="flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-500 hover:text-red-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400 dark:hover:text-red-400"
            >
              <Trash2 className="h-4 w-4" />
            </button>
          )}

          <button
            type="button"
            onClick={onRescanRuntime}
            disabled={probing}
            title="Scan local runtime endpoints for available local models"
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap shrink-0 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${probing ? 'animate-spin' : ''}`} />
            <span className="hidden sm:inline">Scan Local</span>
          </button>

          <button
            type="button"
            onClick={onOpenRuntimeModal}
            title="Configure local model runtime, model, and prompt budget"
            className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-100 whitespace-nowrap shrink-0 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
          >
            <Settings2 className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">Model Setup</span>
          </button>
        </div>
      </div>

      {/* Chat Feed + DeepSeek-style Right-Edge Jump Chip */}
      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        <div
          ref={scrollContainerRef}
          onScroll={handleChatScroll}
          className="flex-1 overflow-y-auto px-4 py-5 pr-7 sm:px-6 sm:pr-9"
        >
          <div className="mx-auto max-w-3xl space-y-5">
            {!probe.connected && (
              <div className="rounded-2xl border border-slate-200 bg-white p-4 sm:p-5 dark:border-slate-800 dark:bg-slate-900/70">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="text-sm font-semibold text-slate-900 dark:text-white">
                      Connect Your Local Model
                    </h3>
                    <p className="mt-1 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
                      Run free open-weight Gemma 4, Gemma 3n, Gemma 3, or CodeGemma completely offline via Ollama (<code className="font-mono">127.0.0.1:11434</code>) or llama.cpp / LM Studio (<code className="font-mono">127.0.0.1:1234</code>).
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={onOpenRuntimeModal}
                    className="min-h-[38px] rounded-lg bg-teal-600 px-3.5 text-xs font-medium text-white hover:bg-teal-500 whitespace-nowrap shrink-0"
                  >
                    Configure Runtime
                  </button>
                </div>
                <div className="mt-3 overflow-x-auto rounded-xl bg-slate-100 px-3.5 py-2.5 font-mono text-xs text-slate-800 dark:bg-slate-950 dark:text-slate-200">
                  npm run setup:models
                </div>
                <p className="mt-2 text-[11px] text-slate-500 dark:text-slate-400">
                  Safe to re-run: it skips Ollama and any model you already have, and only downloads what is missing.
                </p>
              </div>
            )}

            {contextTrimmed && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-300">
                Attached context or older turns were trimmed to fit the local model context window budget.
              </div>
            )}

            {activeSession?.messages.map((msg, msgIndex) => {
              const isStreamingThis = streamingDraft && streamingDraft.msgId === msg.id;
              const displayContent = isStreamingThis ? streamingDraft.text : msg.content;
              const displayThinking = isStreamingThis ? thinkingText : msg.thinking || '';
              const precedingUser =
                msg.role === 'assistant' && msgIndex > 0 && activeSession.messages[msgIndex - 1]?.role === 'user'
                  ? activeSession.messages[msgIndex - 1]
                  : undefined;
              const isUnansweredUser =
                msg.role === 'user' &&
                activeSession.messages[msgIndex + 1]?.role !== 'assistant';
              const versionCount = msg.role === 'assistant' ? (msg.versions?.length ?? 1) : 1;
              const activeVerIdx = msg.role === 'assistant' ? getActiveVersionIndex(msg) : 0;
              const msgSnippetStats =
                msg.role === 'assistant' && !isStreamingThis
                  ? getMessageSnippetStats(activeSession, msg.id, snippets)
                  : null;
              const turnParentSnippetId = precedingUser?.attachments?.find(
                (a) => a.kind === 'snippet'
              )?.id;
              const turnActionKind = precedingUser?.actionKind;
              const isJumpedHighlight = highlightedTurnId === msg.id;

              return (
                <article
                  key={msg.id}
                  id={`chat-msg-${msg.id}`}
                  ref={(el) => {
                    messageRefs.current[msg.id] = el;
                  }}
                  className={`scroll-mt-4 rounded-2xl border p-4 transition-shadow sm:p-5 ${
                    msg.role === 'user'
                      ? 'ml-auto max-w-[92%] border-teal-600/25 bg-teal-50/60 dark:border-teal-500/20 dark:bg-teal-950/20'
                      : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/70'
                  } ${isJumpedHighlight ? 'ring-2 ring-teal-500/70 ring-offset-2 ring-offset-slate-50 dark:ring-offset-[#0B1120]' : ''}`}
                >
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <span className="font-medium text-slate-800 dark:text-slate-200">
                    {msg.role === 'user' ? 'Developer' : msg.model || runtimeConfig.selectedModel}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {msg.role === 'assistant' && versionCount > 1 && !isStreamingThis && (
                      <div
                        role="group"
                        aria-label="Response versions"
                        className="inline-flex items-center overflow-hidden rounded-md border border-slate-200 bg-slate-50 dark:border-slate-700 dark:bg-slate-800/70"
                      >
                        <button
                          type="button"
                          onClick={() => void handleSelectMessageVersion(msg.id, activeVerIdx - 1)}
                          disabled={activeVerIdx === 0 || streaming || compacting}
                          aria-label="Previous response version"
                          title="Previous response version"
                          className="flex h-6 w-6 cursor-pointer items-center justify-center text-slate-500 transition-colors hover:bg-slate-200/70 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-white"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <span className="px-1.5 font-mono text-[11px] font-medium tabular-nums text-slate-700 dark:text-slate-200">
                          v{activeVerIdx + 1}/{versionCount}
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleSelectMessageVersion(msg.id, activeVerIdx + 1)}
                          disabled={activeVerIdx >= versionCount - 1 || streaming || compacting}
                          aria-label="Next response version"
                          title="Next response version"
                          className="flex h-6 w-6 cursor-pointer items-center justify-center text-slate-500 transition-colors hover:bg-slate-200/70 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-40 dark:text-slate-400 dark:hover:bg-slate-700 dark:hover:text-white"
                        >
                          <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                      </div>
                    )}
                    <span className="tabular-nums">
                      {new Date(msg.createdAt).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                      {msg.durationMs ? ` · ${(msg.durationMs / 1000).toFixed(1)}s` : ''}
                      {msg.stats?.tokensPerSecond ? ` · ${msg.stats.tokensPerSecond} tok/s` : ''}
                    </span>
                    {msg.role === 'assistant' && precedingUser && !isStreamingThis &&
                      renderMessageRetryButton(msg, msgIndex, versionCount, 'top')}
                    {msg.role === 'assistant' && msgSnippetStats && !isStreamingThis && (
                      renderMessageSaveAllButton(msg, msgSnippetStats, 'top')
                    )}
                  </div>
                </div>

                {msg.attachments && msg.attachments.length > 0 && (() => {
                  const expandedPreviews: Array<{
                    key: string;
                    snippetId: string;
                    title: string;
                    language: SupportedLanguage;
                    code: string;
                    version?: number;
                    deleted: boolean;
                    truncated?: boolean;
                  }> = [];

                  return (
                    <div className="mb-2.5 space-y-2">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        {msg.attachments.map((att) => {
                          if (att.kind !== 'snippet') {
                            return (
                              <span
                                key={`${att.kind}-${att.id}-${att.startLine ?? ''}`}
                                className="font-mono text-teal-700 dark:text-teal-400"
                              >
                                @{att.kind}:{att.title}
                              </span>
                            );
                          }

                          const liveSnippet = snippets.find((s) => s.id === att.id);
                          const expandKey = `${msg.id}:${att.id}`;
                          const isExpanded = Boolean(expandedAttachmentKeys[expandKey]);

                          if (liveSnippet) {
                            const displayTitle = liveSnippet.title || att.title;
                            const tooltip =
                              liveSnippet.title !== att.title
                                ? `Open "${liveSnippet.title}" in Snippets (attached as "${att.title}")`
                                : `Open "${displayTitle}" in Snippets`;

                            if (isExpanded) {
                              expandedPreviews.push({
                                key: expandKey,
                                snippetId: liveSnippet.id,
                                title: displayTitle,
                                language: liveSnippet.language,
                                code: liveSnippet.code,
                                version: liveSnippet.version,
                                deleted: false,
                              });
                            }

                            return (
                              <span
                                key={`${att.kind}-${att.id}-${att.startLine ?? ''}`}
                                className="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-teal-600/25 bg-teal-500/10 px-2 py-1 text-teal-700 dark:border-teal-500/25 dark:bg-teal-500/10 dark:text-teal-300"
                              >
                                {onOpenSnippet ? (
                                  <button
                                    type="button"
                                    onClick={() => onOpenSnippet(att.id)}
                                    title={tooltip}
                                    aria-label={`Open snippet ${displayTitle} in Snippets tab`}
                                    className="inline-flex max-w-full cursor-pointer items-center gap-1 rounded-sm text-left font-mono underline decoration-teal-600/50 underline-offset-2 transition-colors hover:text-teal-900 hover:decoration-teal-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 dark:decoration-teal-400/50 dark:hover:text-teal-200 dark:hover:decoration-teal-300"
                                  >
                                    <span className="truncate">
                                      @{att.kind}:{displayTitle}
                                    </span>
                                    <ExternalLink className="h-3 w-3 shrink-0 opacity-75" aria-hidden="true" />
                                  </button>
                                ) : (
                                  <span className="truncate font-mono">
                                    @{att.kind}:{displayTitle}
                                  </span>
                                )}

                                <button
                                  type="button"
                                  onClick={() => toggleAttachmentPreview(expandKey)}
                                  aria-expanded={isExpanded}
                                  aria-controls={`attachment-preview-${expandKey}`}
                                  aria-label={
                                    isExpanded
                                      ? `Collapse full code for ${displayTitle}`
                                      : `Expand full code for ${displayTitle}`
                                  }
                                  title={
                                    isExpanded
                                      ? 'Collapse inline code view'
                                      : 'Expand to view full code snippet on this page'
                                  }
                                  className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1.5 py-0.5 font-sans text-[11px] font-medium text-teal-800 transition-colors hover:bg-teal-600/15 dark:text-teal-200 dark:hover:bg-teal-400/15"
                                >
                                  {isExpanded ? (
                                    <>
                                      <ChevronUp className="h-3 w-3 shrink-0" aria-hidden="true" />
                                      Hide code
                                    </>
                                  ) : (
                                    <>
                                      <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
                                      View code
                                    </>
                                  )}
                                </button>
                              </span>
                            );
                          }

                          const snapshot = extractSnippetSnapshotFromSentContext(msg.sentContext, att.title);
                          if (snapshot && isExpanded) {
                            expandedPreviews.push({
                              key: expandKey,
                              snippetId: att.id,
                              title: att.title,
                              language: snapshot.language,
                              code: snapshot.code,
                              deleted: true,
                              truncated: snapshot.truncated,
                            });
                          }

                          return (
                            <span
                              key={`${att.kind}-${att.id}-${att.startLine ?? ''}`}
                              className="inline-flex max-w-full flex-wrap items-center gap-1.5 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2 py-1 text-rose-800 dark:border-rose-400/30 dark:bg-rose-950/40 dark:text-rose-300"
                              title={`Source snippet "${att.title}" was deleted from the Snippets tab`}
                            >
                              <Trash2
                                className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400"
                                aria-label="Deleted snippet"
                              />
                              <span className="truncate font-mono line-through decoration-rose-500/60">
                                @{att.kind}:{att.title}
                              </span>
                              <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                                Deleted
                              </span>
                              {snapshot && (
                                <button
                                  type="button"
                                  onClick={() => toggleAttachmentPreview(expandKey)}
                                  aria-expanded={isExpanded}
                                  aria-controls={`attachment-preview-${expandKey}`}
                                  aria-label={
                                    isExpanded
                                      ? `Collapse captured code snapshot for deleted snippet ${att.title}`
                                      : `Expand captured code snapshot for deleted snippet ${att.title}`
                                  }
                                  title={
                                    isExpanded
                                      ? 'Hide sent code snapshot'
                                      : 'View code snapshot captured when this prompt was sent'
                                  }
                                  className="inline-flex cursor-pointer items-center gap-0.5 rounded px-1.5 py-0.5 font-sans text-[11px] font-medium text-rose-800 transition-colors hover:bg-rose-500/20 dark:text-rose-200"
                                >
                                  {isExpanded ? (
                                    <>
                                      <ChevronUp className="h-3 w-3 shrink-0" aria-hidden="true" />
                                      Hide snapshot
                                    </>
                                  ) : (
                                    <>
                                      <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" />
                                      View snapshot
                                    </>
                                  )}
                                </button>
                              )}
                            </span>
                          );
                        })}
                      </div>

                      {expandedPreviews.length > 0 && (
                        <div className="space-y-2.5">
                          {expandedPreviews.map((item) => (
                            <div
                              key={item.key}
                              id={`attachment-preview-${item.key}`}
                              className={`overflow-hidden rounded-xl border ${
                                item.deleted
                                  ? 'border-rose-500/35 bg-rose-500/5 dark:border-rose-400/25 dark:bg-rose-950/20'
                                  : 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900/70'
                              }`}
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200/80 px-3 py-2 text-xs dark:border-slate-800/80">
                                <div className="flex min-w-0 items-center gap-2">
                                  {item.deleted ? (
                                    <Trash2
                                      className="h-3.5 w-3.5 shrink-0 text-rose-600 dark:text-rose-400"
                                      aria-hidden="true"
                                    />
                                  ) : (
                                    <Code2
                                      className="h-3.5 w-3.5 shrink-0 text-teal-600 dark:text-teal-400"
                                      aria-hidden="true"
                                    />
                                  )}
                                  <span className="truncate font-mono font-medium text-slate-800 dark:text-slate-200">
                                    {item.title}
                                  </span>
                                  {item.version !== undefined && (
                                    <span className="rounded bg-slate-200/70 px-1.5 py-0.5 font-mono text-[10px] text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                                      v{item.version}
                                    </span>
                                  )}
                                  {item.deleted && (
                                    <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                                      Deleted from Snippets · Sent snapshot
                                      {item.truncated ? ' (truncated)' : ''}
                                    </span>
                                  )}
                                </div>
                                <div className="flex items-center gap-3">
                                  {!item.deleted && onOpenSnippet && (
                                    <button
                                      type="button"
                                      onClick={() => onOpenSnippet(item.snippetId)}
                                      className="inline-flex cursor-pointer items-center gap-1 font-medium text-teal-700 hover:underline dark:text-teal-400"
                                    >
                                      Open in Snippets
                                      <ExternalLink className="h-3 w-3" aria-hidden="true" />
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => toggleAttachmentPreview(item.key)}
                                    className="inline-flex cursor-pointer items-center gap-1 text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-slate-200"
                                  >
                                    <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
                                    Collapse
                                  </button>
                                </div>
                              </div>
                              <div className="px-3">
                                <CodeBlock
                                  code={item.code}
                                  language={item.language}
                                  showLineNumbers
                                  onSaveSnippet={
                                    item.deleted
                                      ? (code, language) => void onSaveSnippetFromCode(code, language)
                                      : undefined
                                  }
                                />
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })()}

                {msg.workspaceContext && msg.workspaceContext.items.length > 0 && (
                  <details className="mb-2.5 text-xs text-slate-600 dark:text-slate-400">
                    <summary className="cursor-pointer select-none font-medium hover:text-slate-900 dark:hover:text-slate-200">
                      Project context added: {describeUse(msg.workspaceContext)}
                    </summary>
                    <ul className="mt-1.5 space-y-0.5 font-mono text-[11px]">
                      {msg.workspaceContext.items.map((item, i) => (
                        <li key={`${item.via}-${item.label}-${i}`} className="flex gap-2">
                          <span className="w-16 shrink-0 font-sans uppercase tracking-wide text-slate-400">
                            {item.via === 'retrieved' ? 'found' : item.via}
                          </span>
                          <span className="min-w-0 flex-1 truncate">{item.label}</span>
                          <span className="shrink-0 tabular-nums text-slate-400">{item.tokens}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}

                {msg.role === 'user' ? (
                  <div className="space-y-2.5">
                    <p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-900 dark:text-slate-100">
                      {displayContent}
                    </p>
                    {isUnansweredUser && (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-teal-600/15 pt-2 text-xs text-slate-600 dark:border-teal-500/20 dark:text-slate-400">
                        <span className="text-[11px] text-amber-700 dark:text-amber-400">
                          {streamError && msgIndex === activeSession.messages.length - 1 ? (
                            <span role="alert">
                              {runtimeConfig.selectedModel} could not answer: {streamError}
                              {/memory/i.test(streamError) && ' Try a smaller model, or close other apps to free RAM.'}
                            </span>
                          ) : (
                            'No response received yet (interrupted or timed out).'
                          )}
                        </span>
                        <button
                          type="button"
                          onClick={() => void handleRetryTurn(msgIndex)}
                          disabled={streaming || compacting}
                          aria-label="Retry this prompt"
                          title="Re-run this prompt inside the same conversation"
                          className="inline-flex min-h-[30px] cursor-pointer items-center gap-1.5 rounded-lg border border-teal-600/40 bg-teal-600 px-2.5 text-xs font-medium text-white transition-colors hover:bg-teal-500 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                          Retry
                        </button>
                      </div>
                    )}
                  </div>
                ) : displayContent ? (
                  <div className="space-y-3">
                    {displayThinking && (
                      <details className="rounded-lg border border-slate-200 p-2 font-mono text-xs text-slate-500 dark:border-slate-800 dark:text-slate-400">
                        <summary className="cursor-pointer select-none">Show reasoning</summary>
                        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap">
                          {displayThinking}
                        </pre>
                      </details>
                    )}
                    <MarkdownRenderer
                      content={displayContent}
                      getCodeBlockSaveProps={
                        msgSnippetStats && onSaveAllChatSnippets && !turnParentSnippetId
                          ? (blockIndex) => {
                              const existing = msgSnippetStats.savedByIndex[blockIndex];
                              return {
                                isSaved: Boolean(existing),
                                onOpenSaved:
                                  existing && onOpenSnippet
                                    ? () => onOpenSnippet(existing.id)
                                    : undefined,
                                onSave: () => void handleSaveMessageSnippets(msg.id, blockIndex),
                              };
                            }
                          : undefined
                      }
                      onSaveSnippet={(code, language) =>
                        void onSaveSnippetFromCode(
                          code,
                          language,
                          turnParentSnippetId,
                          turnActionKind
                        )
                      }
                    />
                    {isStreamingThis && (
                      <div
                        role="status"
                        aria-live="polite"
                        className="space-y-1.5 border-t border-slate-200/80 pt-2.5 text-xs text-slate-600 dark:border-slate-800/80 dark:text-slate-300"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-teal-700 dark:text-teal-300">
                            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                            <span className="truncate">{generationStatusLabel}</span>
                          </span>
                          <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                            {waitSeconds}s · ~{estimateTokens(displayContent)} tok
                          </span>
                        </div>
                        <div
                          role="progressbar"
                          aria-label="Local model generation in progress"
                          aria-valuetext={`${generationStatusLabel} ${waitSeconds}s`}
                          className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200/90 dark:bg-slate-800"
                        >
                          <div className="model-progress-bar h-full w-1/3 rounded-full bg-teal-500 dark:bg-teal-400" />
                        </div>
                      </div>
                    )}
                    {msg.edits && !isStreamingThis && (
                      <EditProposalCard
                        proposal={msg.edits}
                        snippets={snippets}
                        busy={streaming || compacting || !onApplyEditToSnippet || !onSaveEditAsVersion}
                        onApply={(ti, args) => handleApplyEdit(msg, ti, args)}
                        onSaveVersion={(ti, args) => handleSaveEditVersion(msg, ti, args)}
                        onUndo={(ti) => handleUndoEdit(msg, ti)}
                        onDismiss={(ti) =>
                          void updateEditTarget(msg.id, ti, { state: 'dismissed', resolvedAt: Date.now() })
                        }
                        onRepair={() => handleRepairClick(msg)}
                        onOpenSnippet={onOpenSnippet}
                      />
                    )}
                    {((msg.savedSnippets && msg.savedSnippets.length > 0) ||
                      (msgSnippetStats && msgSnippetStats.total > 0 && onSaveAllChatSnippets) ||
                      (precedingUser && !isStreamingThis)) && (
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200/80 pt-2.5 text-xs text-slate-600 dark:border-slate-800/80 dark:text-slate-400">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          {msg.savedSnippets && msg.savedSnippets.length > 0 && (
                            <>
                              <span className="inline-flex items-center gap-1 font-medium text-teal-700 dark:text-teal-400">
                                <GitBranch className="h-3.5 w-3.5" aria-hidden="true" />
                                Saved to Snippets
                                {msg.savedSnippets[0]?.parentTitle
                                  ? ` under "${msg.savedSnippets[0].parentTitle}"`
                                  : ''}
                                :
                              </span>
                              {msg.savedSnippets.map((savedRef) => {
                                const liveSaved = snippets.find((s) => s.id === savedRef.id);
                                if (!liveSaved) {
                                  return (
                                    <span
                                      key={savedRef.id}
                                      className="inline-flex max-w-full items-center gap-1 rounded-md border border-rose-500/35 bg-rose-500/10 px-2 py-1 font-mono text-[11px] font-medium text-rose-700 dark:border-rose-400/30 dark:bg-rose-950/40 dark:text-rose-300"
                                      title={`Derived snippet "${savedRef.title}" was deleted from the Snippets tab`}
                                    >
                                      <Trash2
                                        className="h-3 w-3 shrink-0 text-rose-600 dark:text-rose-400"
                                        aria-label="Deleted snippet"
                                      />
                                      <span className="truncate line-through decoration-rose-500/60">
                                        {savedRef.title}
                                      </span>
                                      <span className="font-sans text-[10px] font-semibold">Deleted</span>
                                    </span>
                                  );
                                }
                                return (
                                  <button
                                    key={savedRef.id}
                                    type="button"
                                    onClick={() => onOpenSnippet?.(savedRef.id)}
                                    className="max-w-full truncate rounded-md border border-teal-600/30 bg-teal-500/10 px-2 py-1 font-mono text-[11px] font-medium text-teal-800 hover:bg-teal-500/20 dark:text-teal-300"
                                    title={`Open ${liveSaved.title} in Snippets`}
                                  >
                                    {liveSaved.title}
                                  </button>
                                );
                              })}
                            </>
                          )}
                        </div>
                        {!isStreamingThis && (
                          <div className="ml-auto flex shrink-0 items-center gap-2">
                            {precedingUser &&
                              renderMessageRetryButton(msg, msgIndex, versionCount, 'bottom')}
                            {msgSnippetStats &&
                              renderMessageSaveAllButton(msg, msgSnippetStats, 'bottom')}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : isStreamingThis ? (
                  <div
                    role="status"
                    aria-live="polite"
                    className="space-y-2.5 text-xs text-slate-600 dark:text-slate-300"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex min-w-0 items-center gap-2 font-medium text-teal-700 dark:text-teal-300">
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                        <span className="truncate">{generationStatusLabel}</span>
                      </span>
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                        {waitSeconds}s
                      </span>
                    </div>
                    <div
                      role="progressbar"
                      aria-label="Local model generation in progress"
                      aria-valuetext={`${generationStatusLabel} ${waitSeconds}s`}
                      className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200/90 dark:bg-slate-800"
                    >
                      <div className="model-progress-bar h-full w-1/3 rounded-full bg-teal-500 dark:bg-teal-400" />
                    </div>
                    {thinkingText && (
                      <details className="rounded-lg border border-slate-200 p-2 font-mono text-slate-500 dark:border-slate-800 dark:text-slate-400">
                        <summary className="cursor-pointer select-none">Show reasoning</summary>
                        <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap">
                          {thinkingText}
                        </pre>
                      </details>
                    )}
                  </div>
                ) : (
                  <p className="font-mono text-xs text-amber-600 dark:text-amber-400">
                    No response was saved for this message (the request was interrupted). Send it again.
                  </p>
                )}
              </article>
            );
          })}

          {streamError && activeSession?.messages[activeSession.messages.length - 1]?.role !== 'user' && (
            <div
              role="alert"
              className="rounded-xl border border-red-500/30 bg-red-500/10 p-4 text-xs leading-relaxed text-red-700 dark:text-red-300"
            >
              <strong>Local Inference Error:</strong> {streamError}. Verify that Ollama or llama.cpp is running locally with model <code className="font-mono">{runtimeConfig.selectedModel}</code>.
            </div>
          )}

          {activeSession && activeSession.messages.length <= 1 && (
            <section aria-label="Coding task starters" className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-baseline gap-2">
                  <h3 className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                    Choose a coding task to start
                  </h3>
                  <span className="text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                    {filteredStarters.length} of {CODING_STARTERS.length} templates
                  </span>
                </div>

                <div className="relative w-full sm:w-56">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={starterQuery}
                    onChange={(e) => setStarterQuery(e.target.value)}
                    placeholder="Filter coding tasks…"
                    aria-label="Filter coding starter tasks"
                    className="min-h-[34px] w-full rounded-lg border border-slate-200 bg-white pl-8 pr-7 text-xs text-slate-800 outline-none placeholder:text-slate-400 focus:border-teal-600 dark:border-slate-800 dark:bg-slate-900/70 dark:text-slate-100 dark:placeholder:text-slate-500"
                  />
                  {starterQuery && (
                    <button
                      type="button"
                      onClick={() => setStarterQuery('')}
                      aria-label="Clear task filter"
                      className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  )}
                </div>
              </div>

              <div
                role="group"
                aria-label="Coding task categories"
                className="flex flex-wrap items-center gap-1 rounded-lg bg-slate-100 p-1 dark:bg-slate-900/80"
              >
                {CODING_STARTER_CATEGORIES.map((cat) => {
                  const active = starterCategory === cat.id;
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setStarterCategory(cat.id)}
                      className={`whitespace-nowrap shrink-0 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                        active
                          ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-slate-100'
                          : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                      }`}
                    >
                      {cat.label}
                    </button>
                  );
                })}
              </div>

              {filteredStarters.length > 0 ? (
                <div className="grid gap-2 sm:grid-cols-2">
                  {filteredStarters.map((starter) => (
                    <button
                      key={starter.id}
                      type="button"
                      onClick={() => {
                        setInput(starter.prompt);
                        textareaRef.current?.focus();
                      }}
                      className="rounded-xl border border-slate-200 bg-white p-3.5 text-left transition-colors hover:border-teal-500/50 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900/60 dark:hover:bg-slate-800/60"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                          {starter.label}
                        </span>
                        <span className="shrink-0 whitespace-nowrap text-[11px] text-slate-500 dark:text-slate-400">
                          {starter.stack}
                        </span>
                      </div>
                      <div className="mt-1 line-clamp-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                        {starter.prompt}
                      </div>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-400">
                  <span>No coding tasks match "{starterQuery.trim()}".</span>
                  <button
                    type="button"
                    onClick={() => {
                      setStarterCategory('all');
                      setStarterQuery('');
                    }}
                    className="whitespace-nowrap shrink-0 rounded-lg border border-slate-300 px-2.5 py-1 font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-200 dark:hover:bg-slate-800"
                  >
                    Reset filters
                  </button>
                </div>
              )}
            </section>
          )}

            <div ref={scrollEndRef} />
          </div>
        </div>

        <ChatThreadJumpRail
          turns={conversationTurns}
          activeTurnId={activeTurnId}
          onJumpToTurn={handleJumpToTurn}
        />
      </div>

      {/* Composer */}
      <div className="border-t border-slate-200 bg-white p-3 sm:p-4 dark:border-slate-800 dark:bg-slate-900/80">
        <div className="mx-auto max-w-3xl space-y-2.5">
          <WorkspaceBar
            available={wsState.available}
            serverAvailable={wsState.serverAvailable}
            browserAvailable={wsState.browserAvailable}
            directPickerAvailable={wsState.directPickerAvailable}
            needsPermission={wsState.needsPermission}
            workspace={activeSession?.workspace}
            info={wsState.info}
            connecting={wsState.connecting}
            error={wsState.error}
            openError={openError}
            opening={opening}
            knownPaths={knownWorkspacePaths}
            inputBudget={inputBudgetTokens(promptBudget)}
            preview={workspacePreview}
            previewing={previewing}
            excluded={excludedKeys}
            busy={streaming || compacting || gathering}
            onOpen={(p) => void handleOpenWorkspace(p)}
            onBrowseServer={(initialDir, signal) => handleBrowseServerFolder(initialDir, signal)}
            onCancelBrowseServer={handleCancelBrowseServerFolder}
            onPickBrowser={() => void handlePickBrowserFolder()}
            onPickBrowserFiles={(files) => void handlePickBrowserFiles(files)}
            onReconnectBrowser={() => void wsState.reconnectBrowser()}
            onClose={handleCloseWorkspace}
            onToggle={handleToggleWorkspace}
            onPreview={() => void handlePreviewWorkspace()}
            onToggleExcluded={(key) =>
              setExcludedKeys((prev) => {
                const next = new Set(prev);
                if (next.has(key)) next.delete(key);
                else next.add(key);
                return next;
              })
            }
          />
          {isActivelyGenerating && (
            <div
              role="status"
              aria-live="polite"
              data-testid="generation-progress-bar"
              className="space-y-1.5 rounded-xl border border-teal-600/30 bg-teal-50/70 px-3 py-2 text-xs text-teal-900 dark:border-teal-500/30 dark:bg-teal-950/30 dark:text-teal-100"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-teal-600 dark:text-teal-400" aria-hidden="true" />
                  <span className="truncate">
                    {streamingSessionId && activeSession && streamingSessionId !== activeSession.id
                      ? `Answering in another chat · ${generationStatusLabel}`
                      : generationStatusLabel}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-teal-700 dark:text-teal-300">
                    {waitSeconds}s
                  </span>
                </span>
                <button
                  type="button"
                  onClick={handleViewLiveResponse}
                  className="shrink-0 cursor-pointer rounded-md border border-teal-600/40 bg-white/80 px-2.5 py-0.5 text-[11px] font-medium text-teal-800 hover:bg-white dark:border-teal-500/40 dark:bg-slate-900/80 dark:text-teal-200 dark:hover:bg-slate-900"
                >
                  View live response
                </button>
              </div>
              <div
                role="progressbar"
                aria-label="Response generation progress"
                aria-valuetext={`${generationStatusLabel} ${waitSeconds}s`}
                className="h-1.5 w-full overflow-hidden rounded-full bg-teal-200/70 dark:bg-teal-950"
              >
                <div className="model-progress-bar h-full w-1/3 rounded-full bg-teal-600 dark:bg-teal-400" />
              </div>
            </div>
          )}
          <ContextBar
            usage={meterUsage}
            lastStats={lastStats}
            summary={activeSession?.summary}
            streaming={streaming}
            compacting={compacting}
            onCompactNow={() => void handleCompactNow()}
            onCancelCompaction={handleStop}
            onSaveSummary={handleSaveSummary}
            onClearSummary={() => persistSummary(undefined)}
          />

          {onSaveEditAsVersion && attachments.some((a) => a.kind === 'snippet') && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <button
                type="button"
                role="switch"
                aria-checked={editMode}
                onClick={() => setPendingActionKind(editMode ? undefined : 'edit')}
                className={`inline-flex min-h-[32px] items-center gap-1.5 rounded-lg border px-2.5 font-medium transition-colors ${
                  editMode
                    ? 'border-teal-600/50 bg-teal-500/15 text-teal-800 dark:text-teal-300'
                    : 'border-slate-300 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
                }`}
              >
                <FilePenLine className="h-3.5 w-3.5" aria-hidden="true" />
                Edit mode {editMode ? 'on' : 'off'}
              </button>
              {editMode && (
                <span className="text-slate-500 dark:text-slate-400">
                  The model proposes small changes you can review, accept per change, apply or undo.
                </span>
              )}
            </div>
          )}

          {showAttachDrawer && (
            <div className="max-h-52 overflow-y-auto rounded-xl border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-950">
              <div className="mb-2 flex items-center justify-between text-xs font-medium text-slate-700 dark:text-slate-300">
                <span>Attach Local Snippets or Docs to Model Context</span>
                <button
                  type="button"
                  onClick={() => setShowAttachDrawer(false)}
                  aria-label="Close attachment drawer"
                  className="flex min-h-[36px] min-w-[36px] items-center justify-center rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <div className="grid gap-1.5 sm:grid-cols-2">
                {snippets.map((s) => {
                  const active = attachments.some((a) => a.kind === 'snippet' && a.id === s.id);
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() =>
                        toggleAttachment({ kind: 'snippet', id: s.id, title: s.title })
                      }
                      className={`flex min-h-[38px] items-center gap-2 rounded-lg border px-2.5 text-left text-xs ${
                        active
                          ? 'border-teal-600 bg-teal-500/10 text-teal-800 dark:text-teal-300'
                          : 'border-slate-200 bg-white text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300'
                      }`}
                    >
                      <Code2 className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{s.title}</span>
                    </button>
                  );
                })}
                {docs.map((d) => {
                  const active = attachments.some((a) => a.kind === 'doc' && a.id === d.id);
                  return (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() =>
                        toggleAttachment({ kind: 'doc', id: d.id, title: d.title })
                      }
                      className={`flex min-h-[38px] items-center gap-2 rounded-lg border px-2.5 text-left text-xs ${
                        active
                          ? 'border-teal-600 bg-teal-500/10 text-teal-800 dark:text-teal-300'
                          : 'border-slate-200 bg-white text-slate-700 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-300'
                      }`}
                    >
                      <BookOpen className="h-3.5 w-3.5 shrink-0" />
                      <span className="truncate">{d.title}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {attachments.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
              <span>Context:</span>
              {attachments.map((att) => (
                <button
                  key={`${att.kind}-${att.id}-${att.startLine ?? ''}`}
                  type="button"
                  onClick={() => toggleAttachment(att)}
                  className="inline-flex min-h-[32px] items-center gap-1 rounded-md border border-slate-200 bg-slate-100 px-2 py-1 font-mono text-[11px] hover:text-red-600 dark:border-slate-800 dark:bg-slate-800 dark:hover:text-red-400"
                >
                  {att.title} ×
                </button>
              ))}
            </div>
          )}

          <div className="flex items-end gap-2">
            <button
              type="button"
              onClick={() => setShowAttachDrawer((v) => !v)}
              aria-label="Attach local context"
              className={`flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl border transition-colors ${
                showAttachDrawer || attachments.length > 0
                  ? 'border-teal-600/40 bg-teal-500/10 text-teal-700 dark:text-teal-300'
                  : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              <Paperclip className="h-4 w-4" />
            </button>

            <div className="relative min-w-0 flex-1">
              {mentionOpen && (
                <div className="absolute bottom-full left-0 right-0 z-20 mb-2">
                  <MentionPopup
                    candidates={mentionCandidates}
                    activeIndex={Math.min(mentionIndex, Math.max(0, mentionCandidates.length - 1))}
                    loading={mentionLoading}
                    idPrefix={mentionId}
                    onSelect={selectMention}
                    onHover={setMentionIndex}
                    onDismiss={() => {
                      if (mention) setDismissedAt(mention.start);
                      textareaRef.current?.focus();
                    }}
                  />
                </div>
              )}
              <textarea
                ref={textareaRef}
                rows={2}
                value={input}
                onChange={(e) => {
                  setInput(e.target.value);
                  setCaret(e.currentTarget.selectionStart ?? e.target.value.length);
                }}
                onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
                role="combobox"
                aria-expanded={mentionOpen && mentionCandidates.length > 0}
                aria-controls={mentionOpen && mentionCandidates.length > 0 ? `${mentionId}-list` : undefined}
                aria-autocomplete="list"
                aria-activedescendant={
                  mentionOpen && mentionCandidates.length > 0
                    ? mentionOptionId(mentionId, Math.min(mentionIndex, mentionCandidates.length - 1))
                    : undefined
                }
                onKeyDown={(e) => {
                  if (mentionOpen) {
                    const n = mentionCandidates.length;
                    if (n > 0 && e.key === 'ArrowDown') {
                      e.preventDefault();
                      setMentionIndex((i) => (i + 1) % n);
                      return;
                    }
                    if (n > 0 && e.key === 'ArrowUp') {
                      e.preventDefault();
                      setMentionIndex((i) => (i - 1 + n) % n);
                      return;
                    }
                    if (n > 0 && (e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) {
                      e.preventDefault();
                      selectMention(mentionCandidates[Math.min(mentionIndex, n - 1)]);
                      return;
                    }
                    if (e.key === 'Escape' && mention) {
                      e.preventDefault();
                      setDismissedAt(mention.start);
                      return;
                    }
                  }
                  if (e.key === 'Enter' && !e.shiftKey) {
                    e.preventDefault();
                    handleSend();
                  }
                }}
                placeholder="Ask your local model to write, debug, refactor, explain, expand, and test code... (type @ to attach files, symbols, git changes, snippets or docs)"
                className="max-h-40 min-h-[44px] w-full resize-none rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm text-slate-900 outline-none focus:border-teal-600 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-100"
              />
            </div>

            {streaming ? (
              <button
                type="button"
                onClick={handleStop}
                aria-label="Stop generation"
                className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl bg-red-600 text-white hover:bg-red-500"
              >
                <Square className="h-4 w-4 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => handleSend()}
                disabled={!input.trim()}
                aria-label="Send prompt to the local model"
                className="flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded-xl bg-teal-600 text-white transition-colors hover:bg-teal-500 disabled:opacity-40"
              >
                <Send className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
