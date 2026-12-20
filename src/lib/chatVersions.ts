import type { ChatMessage, ChatMessageVersion } from '../types/vault';

/**
 * Captures the renderable/content fields of an assistant message as a version snapshot.
 */
export function snapshotMessageVersion(msg: ChatMessage): ChatMessageVersion {
  return {
    content: msg.content,
    ...(msg.thinking !== undefined ? { thinking: msg.thinking } : {}),
    ...(msg.model !== undefined ? { model: msg.model } : {}),
    createdAt: msg.createdAt,
    ...(msg.durationMs !== undefined ? { durationMs: msg.durationMs } : {}),
    ...(msg.stats !== undefined ? { stats: msg.stats } : {}),
    ...(msg.edits !== undefined ? { edits: msg.edits } : {}),
    ...(msg.savedSnippets !== undefined ? { savedSnippets: msg.savedSnippets } : {}),
  };
}

/**
 * Returns the ordered list of response versions (v1, v2, v3...) for an assistant message.
 */
export function getMessageVersions(msg: ChatMessage): ChatMessageVersion[] {
  if (msg.versions && msg.versions.length > 0) {
    return msg.versions;
  }
  return [snapshotMessageVersion(msg)];
}

/**
 * Returns the 0-based index of the active response version, clamped to valid bounds.
 */
export function getActiveVersionIndex(msg: ChatMessage): number {
  const count = msg.versions?.length ?? 1;
  if (count <= 1) return 0;
  const raw = msg.activeVersionIndex ?? count - 1;
  if (!Number.isInteger(raw)) return count - 1;
  return Math.max(0, Math.min(count - 1, raw));
}

/**
 * Applies a chosen version's fields onto the top level of `msg` so all existing
 * consumers (context replay, Markdown renderer, snippet extraction, edit cards)
 * operate on whichever version the user currently selected.
 */
function applyVersionFields(
  msg: ChatMessage,
  version: ChatMessageVersion,
  versions: ChatMessageVersion[],
  activeVersionIndex: number
): ChatMessage {
  return {
    ...msg,
    content: version.content,
    thinking: version.thinking,
    model: version.model,
    createdAt: version.createdAt,
    durationMs: version.durationMs,
    stats: version.stats,
    edits: version.edits,
    savedSnippets: version.savedSnippets,
    versions: versions.length > 1 ? versions : undefined,
    activeVersionIndex: versions.length > 1 ? activeVersionIndex : undefined,
  };
}

/**
 * Appends a regenerated response as the next version (v2, v3, ...) on the same
 * assistant message while preserving all prior versions. If the existing message
 * was completely empty (e.g. failed/interrupted before emitting text), it is
 * replaced instead of creating an empty v1.
 */
export function appendMessageVersion(
  msg: ChatMessage,
  nextVersion: ChatMessageVersion
): ChatMessage {
  const hasExistingHistory = Boolean(msg.versions && msg.versions.length > 0);
  const existingHasContent = msg.content.trim().length > 0;

  if (!hasExistingHistory && !existingHasContent) {
    return applyVersionFields(msg, nextVersion, [nextVersion], 0);
  }

  const prevVersions = getMessageVersions(msg);
  const versions = [...prevVersions, nextVersion];
  const nextIndex = versions.length - 1;
  return applyVersionFields(msg, nextVersion, versions, nextIndex);
}

/**
 * Switches the displayed/active version of an assistant message to `index`.
 */
export function selectMessageVersion(msg: ChatMessage, index: number): ChatMessage {
  const versions = getMessageVersions(msg);
  if (versions.length <= 1) return msg;
  const clamped = Math.max(0, Math.min(versions.length - 1, index));
  return applyVersionFields(msg, versions[clamped], versions, clamped);
}

/**
 * Updates `savedSnippets` on both the top-level message and the currently active
 * entry inside `versions` so switching versions keeps each version's saved refs intact.
 */
export function mergeSavedSnippetsOnActiveVersion(
  msg: ChatMessage,
  addedRefs: NonNullable<ChatMessage['savedSnippets']>
): ChatMessage {
  if (addedRefs.length === 0) return msg;
  const existingRefs = msg.savedSnippets || [];
  const seen = new Set(existingRefs.map((r) => r.id));
  const merged = [...existingRefs, ...addedRefs.filter((r) => !seen.has(r.id))];

  if (!msg.versions || msg.versions.length <= 1) {
    return { ...msg, savedSnippets: merged };
  }

  const activeIdx = getActiveVersionIndex(msg);
  const nextVersions = msg.versions.map((v, idx) =>
    idx === activeIdx ? { ...v, savedSnippets: merged } : v
  );
  return {
    ...msg,
    savedSnippets: merged,
    versions: nextVersions,
  };
}
