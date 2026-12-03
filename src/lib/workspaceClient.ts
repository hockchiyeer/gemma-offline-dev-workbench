import type {
  BrowseWorkspaceResult,
  EmbeddingSetting,
  FileListResult,
  FileRead,
  GitOp,
  GitResult,
  RepoMapResult,
  SearchMode,
  SearchResult,
  SymbolHit,
  TreeEntry,
  WorkspaceInfo,
} from '../types/workspace';

export interface WorkspaceConnectionLike {
  readonly root: string;
  readonly mode: 'server' | 'browser';
  open(signal?: AbortSignal): Promise<WorkspaceInfo>;
  close(): Promise<{ ok: boolean }>;
  info(signal?: AbortSignal): Promise<WorkspaceInfo>;
  files(query: string, limit?: number, signal?: AbortSignal): Promise<FileListResult>;
  tree(dir?: string, depth?: number, signal?: AbortSignal): Promise<TreeEntry[]>;
  read(path: string, startLine?: number, endLine?: number, signal?: AbortSignal): Promise<FileRead>;
  symbols(query: string, limit?: number, signal?: AbortSignal): Promise<SymbolHit[]>;
  search(query: string, mode?: SearchMode, limit?: number, signal?: AbortSignal): Promise<SearchResult>;
  repoMap(maxTokens?: number, focus?: string[], signal?: AbortSignal, query?: string): Promise<RepoMapResult>;
  git(gitOp: GitOp, signal?: AbortSignal): Promise<GitResult>;
}

export async function probeWorkspaceAvailable(signal?: AbortSignal): Promise<boolean> {
  try {
    const res = await fetch('/api/workspace/status', { signal });
    if (!res.ok) return false;
    const json = (await res.json()) as { available?: unknown };
    return json.available === true;
  } catch {
    return false;
  }
}

export async function browseServerWorkspace(
  initialDir?: string,
  signal?: AbortSignal
): Promise<BrowseWorkspaceResult> {
  const res = await fetch('/api/workspace/browse', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-GemmaVault-Workspace': '1',
    },
    body: JSON.stringify(initialDir ? { initialDir } : {}),
    signal,
  });
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const rawMsg =
      parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : `Folder picker failed (HTTP ${res.status})`;
    if (res.status === 404 && /unknown workspace operation/i.test(rawMsg)) {
      throw new Error(
        'Folder browsing requires restarting the local server (re-run npm start or npm run dev), or paste the folder path above.'
      );
    }
    throw new Error(rawMsg);
  }
  return parsed as BrowseWorkspaceResult;
}

export async function cancelServerWorkspaceBrowse(): Promise<{ cancelled: boolean }> {
  try {
    const res = await fetch('/api/workspace/browse-cancel', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GemmaVault-Workspace': '1',
      },
      body: JSON.stringify({}),
    });
    if (!res.ok) return { cancelled: false };
    return (await res.json()) as { cancelled: boolean };
  } catch {
    return { cancelled: false };
  }
}

const LAST_WORKSPACE_PATH_KEY = 'gemmavault_last_workspace_path';

export function loadLastWorkspacePath(): string {
  try {
    if (typeof localStorage === 'undefined') return '';
    return localStorage.getItem(LAST_WORKSPACE_PATH_KEY) || '';
  } catch {
    return '';
  }
}

export function saveLastWorkspacePath(rawPath: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const trimmed = rawPath.trim();
    if (trimmed) {
      localStorage.setItem(LAST_WORKSPACE_PATH_KEY, trimmed);
    } else {
      localStorage.removeItem(LAST_WORKSPACE_PATH_KEY);
    }
  } catch {
    // Ignore disabled storage or quota errors.
  }
}

export class WorkspaceConnection implements WorkspaceConnectionLike {
  readonly root: string;
  readonly mode = 'server' as const;
  private readonly embedding: EmbeddingSetting | null;

  constructor(root: string, embedding: EmbeddingSetting | null = null) {
    this.root = root;
    this.embedding = embedding;
  }

  private async call<T>(op: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`/api/workspace/${op}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-GemmaVault-Workspace': '1',
      },
      body: JSON.stringify({ root: this.root, ...body }),
      signal,
    });
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!res.ok) {
      const msg =
        parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
          ? (parsed as { error: string }).error
          : `Workspace ${op} failed (HTTP ${res.status})`;
      throw new Error(msg);
    }
    return parsed as T;
  }

  open(signal?: AbortSignal): Promise<WorkspaceInfo> {
    return this.call<WorkspaceInfo>('open', { embedding: this.embedding }, signal);
  }

  close(): Promise<{ ok: boolean }> {
    return this.call<{ ok: boolean }>('close', {});
  }

  info(signal?: AbortSignal): Promise<WorkspaceInfo> {
    return this.call<WorkspaceInfo>('info', { embedding: this.embedding }, signal);
  }

  files(query: string, limit = 8, signal?: AbortSignal): Promise<FileListResult> {
    return this.call<FileListResult>('files', { query, limit }, signal);
  }

  tree(dir = '', depth = 2, signal?: AbortSignal): Promise<TreeEntry[]> {
    return this.call<TreeEntry[]>('tree', { dir, depth }, signal);
  }

  read(path: string, startLine?: number, endLine?: number, signal?: AbortSignal): Promise<FileRead> {
    return this.call<FileRead>('read', { path, startLine, endLine }, signal);
  }

  symbols(query: string, limit = 6, signal?: AbortSignal): Promise<SymbolHit[]> {
    return this.call<SymbolHit[]>('symbols', { query, limit }, signal);
  }

  search(
    query: string,
    mode: SearchMode = 'hybrid',
    limit = 6,
    signal?: AbortSignal
  ): Promise<SearchResult> {
    return this.call<SearchResult>(
      'search',
      { query, mode, limit, embedding: this.embedding },
      signal
    );
  }

  repoMap(maxTokens = 800, focus: string[] = [], signal?: AbortSignal, query?: string): Promise<RepoMapResult> {
    return this.call<RepoMapResult>('map', { maxTokens, focus, query }, signal);
  }

  git(gitOp: GitOp, signal?: AbortSignal): Promise<GitResult> {
    return this.call<GitResult>('git', { gitOp }, signal);
  }
}
