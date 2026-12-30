import { withModelName } from '../src/lib/gemmaClient.ts';
import { closeDom, domWindow, pressKey, textOf, typeInto } from './support/domEnv.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createApp } from '../server.ts';
import { createWorkspaceManager } from '../server/workspace/workspace.ts';
import { ConfirmProvider } from '../src/components/ConfirmDialog.tsx';
import { GemmaAssistantPane } from '../src/components/GemmaAssistantPane.tsx';
import { SnippetsView } from '../src/components/SnippetsView.tsx';
import { createSessionSnippetGroup } from '../src/lib/snippetLineage.ts';
import type { ChatMessage, ChatSession, CodeSnippet, LocalRuntimeConfig } from '../src/types/vault.ts';
import { cleanupProjects, makeProject } from './support/workspaceFixture.ts';

// ---- infrastructure: the real GemmaVault server, plus a fake Ollama that records what it is sent ----
interface ChatCall {
  messages: Array<{ role: string; content: string }>;
  options?: Record<string, unknown>;
}

let appServer: http.Server;
let appBase = '';
let ollamaServer: http.Server;
let ollamaBase = '';
const chatCalls: ChatCall[] = [];
const realFetch = globalThis.fetch;

let browseHandler: (
  initialDir?: string,
  signal?: AbortSignal
) => Promise<{ supported: boolean; cancelled: boolean; path: string | null }> = async () => ({
  supported: false,
  cancelled: false,
  path: null,
});
let cancelBrowseHandler: () => boolean = () => false;

before(async () => {
  appServer = http.createServer(
    createApp({
      workspaceManager: createWorkspaceManager({
        pickFolder: (initialDir, signal) => browseHandler(initialDir, signal),
        cancelFolder: () => cancelBrowseHandler(),
      }),
      allowWorkspace: true,
    })
  );
  await new Promise<void>((r) => appServer.listen(0, '127.0.0.1', r));
  appBase = `http://127.0.0.1:${(appServer.address() as { port: number }).port}`;

  ollamaServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.url === '/api/chat') {
        chatCalls.push(JSON.parse(body) as ChatCall);
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.end(
          JSON.stringify({
            message: { role: 'assistant', content: 'The retry loop backs off exponentially.' },
            done: false,
          }) +
            '\n' +
            JSON.stringify({
              message: { role: 'assistant', content: '' },
              done: true,
              done_reason: 'stop',
              prompt_eval_count: 10,
              eval_count: 5,
            }) +
            '\n'
        );
        return;
      }
      res.writeHead(404).end();
    });
  });
  await new Promise<void>((r) => ollamaServer.listen(0, '127.0.0.1', r));
  ollamaBase = `http://127.0.0.1:${(ollamaServer.address() as { port: number }).port}`;

  // The app calls relative URLs; point them at the test server.
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return realFetch(url.startsWith('/') ? `${appBase}${url}` : url, init);
  }) as typeof fetch;
});

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise<void>((r) => appServer.close(() => r()));
  await new Promise<void>((r) => ollamaServer.close(() => r()));
  await cleanupProjects();
  await closeDom();
});

// ---- harness ----
const SYSTEM_PROMPT = 'You are a careful local coding assistant.';
const noop = () => {};
const baseSession = (over: Partial<ChatSession> = {}): ChatSession => ({
  id: 'chat-1',
  projectId: 'p',
  title: 'Billing chat',
  createdAt: 1,
  updatedAt: 1,
  messages: [],
  ...over,
});
const snippet = (): CodeSnippet => ({
  id: 'sn1',
  projectId: 'p',
  title: 'Retry helper',
  language: 'typescript',
  code: 'export const retry = 1;',
  notes: '',
  tags: [],
  favorite: false,
  createdAt: 1,
  updatedAt: 1,
});

interface Mounted {
  container: HTMLElement;
  sessions: () => ChatSession[];
  unmount: () => Promise<void>;
}

async function mount(initial: ChatSession): Promise<Mounted> {
  let latest: ChatSession[] = [initial];
  const config: LocalRuntimeConfig = {
    kind: 'ollama',
    baseUrl: ollamaBase,
    selectedModel: 'gemma4:e4b',
    temperature: 0.2,
    maxTokens: 512,
    contextTokens: 16384,
    reasoning: 'off',
    systemPrompt: SYSTEM_PROMPT,
  };
  const Harness: React.FC = () => {
    const [sessions, setSessions] = useState<ChatSession[]>([initial]);
    latest = sessions;
    return React.createElement(
      ConfirmProvider,
      null,
      React.createElement(GemmaAssistantPane, {
        sessions,
        activeSessionId: 'chat-1',
        onSelectSession: noop,
        onCreateSession: noop,
        onUpdateSession: async (s: ChatSession) => {
          setSessions((prev) => prev.map((x) => (x.id === s.id ? s : x)));
        },
        onDeleteSession: async () => {},
        snippets: [snippet()],
        docs: [],
        runtimeConfig: config,
        probe: { connected: true, transport: 'direct', models: [], recommendedModel: null },
        probing: false,
        onRescanRuntime: async () => {},
        onOpenRuntimeModal: noop,
        onSaveSnippetFromCode: async () => {},
        onSaveGeneratedSnippets: async () => [],
        onClearQueuedPrompt: noop,
      })
    );
  };
  const container = domWindow.document.createElement('div') as unknown as HTMLElement;
  domWindow.document.body.appendChild(container as never);
  const root: Root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(Harness));
  });
  return {
    container,
    sessions: () => latest,
    unmount: async () => {
      await act(async () => root.unmount());
    },
  };
}

async function settle(ms = 40) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

async function waitUntil(cond: () => boolean, what: string, ms = 4000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${what}`);
    await settle(25);
  }
}

const button = (c: HTMLElement, label: string | RegExp) =>
  [...c.querySelectorAll('button')].find((b) =>
    typeof label === 'string'
      ? textOf(b).includes(label)
      : label.test(textOf(b)) || label.test(b.getAttribute('aria-label') ?? '')
  ) as HTMLButtonElement | undefined;
const textarea = (c: HTMLElement) => c.querySelector('textarea') as HTMLTextAreaElement;

async function openWorkspaceThroughUi(m: Mounted, root: string) {
  await waitUntil(
    () => !!button(m.container, 'Open project folder'),
    'the Open project folder button (server probe)'
  );
  await act(async () => button(m.container, 'Open project folder')!.click());
  const input = m.container.querySelector('input[type="text"][list]') as HTMLInputElement;
  assert.ok(input, 'the folder form is shown');
  await act(async () => typeInto(input, root));
  await act(async () => {
    (m.container.querySelector('form') as HTMLFormElement).dispatchEvent(
      new domWindow.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event
    );
  });
  await waitUntil(() => m.sessions()[0].workspace !== undefined, 'the workspace to be saved on the chat');
  await waitUntil(() => /9 files/.test(textOf(m.container)), 'file count to show');
}

// ---- the end-to-end scenario ----
test('open a folder, @-mention a file, ask a question: the model receives the file, search hits, outline and notes (and nothing else changes)', async () => {
  chatCalls.length = 0;
  const root = await makeProject();
  const m = await mount(baseSession());
  try {
    assert.equal(m.sessions()[0].workspace, undefined);
    await openWorkspaceThroughUi(m, root);
    const ws = m.sessions()[0].workspace!;
    assert.equal(ws.path, root, 'the canonical path is stored');
    assert.deepEqual([ws.repoMap, ws.autoRetrieve], [true, true]);
    assert.ok(textOf(m.container).includes('9 files'));
    assert.ok(button(m.container, 'Preview'));

    // Type "@pay": a popup offers the file once the (debounced) search returns.
    const ta = textarea(m.container);
    await act(async () => typeInto(ta, 'Explain @pay', 12));
    await waitUntil(
      () => !!m.container.querySelector('[role="listbox"] [role="option"]'),
      'mention suggestions'
    );
    const optionEls = [...m.container.querySelectorAll('[role="option"]')];
    const options = optionEls.map((o) => textOf(o));
    assert.ok(options[0].includes('src/payments.ts'), options.join(' | '));
    assert.equal(ta.getAttribute('aria-expanded'), 'true');
    assert.equal(ta.getAttribute('aria-activedescendant'), optionEls[0].id);
    assert.ok(optionEls.every((o) => (o as HTMLElement).tabIndex === -1), 'option buttons are excluded from Tab order');

    // Pick it with the keyboard.
    await act(async () => pressKey(ta, 'Enter'));
    assert.equal(textarea(m.container).value, 'Explain', 'the @token is replaced by an attachment chip');
    assert.ok(/Context:.*src\/payments\.ts/.test(textOf(m.container)));
    assert.equal(m.container.querySelector('[role="listbox"]'), null);

    // Ask the question.
    await act(async () => typeInto(textarea(m.container), 'Explain how failed payments are retried'));
    await act(async () => button(m.container, /Send prompt/)!.click());

    await waitUntil(() => chatCalls.length === 1, 'the chat request to reach the model');
    await waitUntil(
      () => m.sessions()[0].messages.some((x) => x.role === 'assistant' && x.content.includes('backs off')),
      'the reply to be stored'
    );

    const call = chatCalls[0];
    assert.equal(call.messages[0].role, 'system');
    assert.equal(call.messages[0].content, withModelName(SYSTEM_PROMPT, 'gemma4:e4b'), 'the system prompt is untouched (keeps the runtime cache warm)');
    const user = call.messages[call.messages.length - 1];
    assert.equal(user.role, 'user');
    assert.ok(user.content.endsWith('--- REQUEST ---\nExplain how failed payments are retried'));
    assert.ok(user.content.includes('--- INSTRUCTIONS: Workspace notes ---'));
    assert.ok(user.content.includes('--- FILE: src/payments.ts ---\n```typescript\n'), 'the mentioned file, fenced');
    assert.ok(user.content.includes('export async function retryFailedPayment'));
    assert.ok(user.content.includes('--- RETRIEVED: src/invoice.ts:'), 'auto-search added related code');
    assert.ok(!user.content.includes('--- RETRIEVED: src/payments.ts'), 'but did not repeat the file already attached');
    assert.ok(user.content.includes('--- REPO MAP:'), 'and the project outline');
    assert.ok(!/SUPER_SECRET|secret_gateway|PRIVATE KEY/.test(user.content), 'secrets never reach the model');
    assert.ok(user.content.indexOf('--- FILE:') < user.content.indexOf('--- RETRIEVED:'));
    assert.ok(user.content.indexOf('--- RETRIEVED:') < user.content.indexOf('--- REPO MAP:'));

    // The stored message records what was added, and the transcript shows it.
    const stored = m.sessions()[0].messages.find((x) => x.role === 'user') as ChatMessage;
    assert.ok(stored.sentContext?.includes('src/payments.ts'));
    assert.equal(stored.workspaceContext?.workspaceName, root.split(/[\\/]/).pop());
    assert.deepEqual(
      [...new Set(stored.workspaceContext!.items.map((i) => i.via))].sort(),
      ['map', 'mention', 'retrieved']
    );
    assert.equal(stored.content, 'Explain how failed payments are retried', 'the visible message is just what the user typed');
    assert.deepEqual(stored.attachments, [{ kind: 'file', id: 'src/payments.ts', title: 'src/payments.ts' }]);
    await waitUntil(
      () => /Project context added:.*mentioned.*found by search.*project outline/.test(textOf(m.container)),
      'the disclosure under the message'
    );

    // A follow-up reuses the exact earlier text (prompt-cache friendly) and adds fresh context.
    await act(async () => typeInto(textarea(m.container), 'And what about refunds?'));
    await act(async () => button(m.container, /Send prompt/)!.click());
    await waitUntil(() => chatCalls.length === 2, 'the follow-up request');
    const second = chatCalls[1].messages;
    assert.deepEqual(
      second.slice(0, chatCalls[0].messages.length),
      chatCalls[0].messages,
      'the first request is an exact prefix of the second'
    );
    assert.ok(second[second.length - 1].content.includes('refunds'));
  } finally {
    await m.unmount();
  }
});

test('Browse… populates and persists the directory path until manually altered or replaced via Browse…, and blur loads typed paths without an Open button', async () => {
  const root = await makeProject();
  const root2 = await makeProject();
  let m = await mount(baseSession());
  try {
    await waitUntil(
      () => !!button(m.container, 'Open project folder'),
      'Open project folder button'
    );
    await act(async () => button(m.container, 'Open project folder')!.click());

    let input = m.container.querySelector('input[type="text"][list]') as HTMLInputElement;
    assert.ok(input, 'path input is visible');
    assert.equal(
      [...m.container.querySelectorAll('button')].some((b) => textOf(b) === 'Open'),
      false,
      'redundant Open button should not be shown'
    );
    const browseBtn = button(m.container, 'Browse…');
    assert.ok(browseBtn, 'Browse button is visible when server is available');

    // First verify that if the picked directory cannot be opened, the path field stays populated so the user can inspect/edit it.
    browseHandler = async () => ({ supported: true, cancelled: false, path: '/nonexistent/workspace/dir' });
    await act(async () => browseBtn.click());
    await waitUntil(() => input.value === '/nonexistent/workspace/dir', 'path field populated with invalid path');
    await waitUntil(() => Boolean(m.container.querySelector('[role="alert"]')), 'open error shown');

    // Clicking Cancel suppresses blur-open and closes the form without opening.
    const cancelBtn = button(m.container, 'Cancel')!;
    await act(async () => {
      cancelBtn.dispatchEvent(new domWindow.MouseEvent('mousedown', { bubbles: true }) as unknown as Event);
      input.dispatchEvent(
        new domWindow.FocusEvent('focusout', { bubbles: true, relatedTarget: cancelBtn as never }) as unknown as Event
      );
      cancelBtn.click();
    });
    assert.equal(m.sessions()[0].workspace, undefined, 'Cancel must not trigger blur-open');
    await waitUntil(() => !!button(m.container, 'Open project folder'), 'Open project folder button returned after Cancel');

    // Reopen form, type/paste a valid path and shift focus away (blur): loads repository without clicking Open.
    await act(async () => button(m.container, 'Open project folder')!.click());
    input = m.container.querySelector('input[type="text"][list]') as HTMLInputElement;
    await act(async () => typeInto(input, root2));
    await act(async () => {
      const outside = m.container.querySelector('textarea');
      input.dispatchEvent(
        new domWindow.FocusEvent('focusout', { bubbles: true, relatedTarget: outside as never }) as unknown as Event
      );
    });
    await waitUntil(() => m.sessions()[0].workspace?.path === root2, 'blur loads typed/pasted directory path');
    await waitUntil(() => /9 files/.test(textOf(m.container)), 'repository file count shown after blur');

    // Disconnect workspace and reopen form: persisted path remains populated.
    await act(async () => button(m.container, /Close project folder/)!.click());
    await waitUntil(() => !!button(m.container, 'Open project folder'), 'Open project folder button returns');
    await act(async () => button(m.container, 'Open project folder')!.click());
    input = m.container.querySelector('input[type="text"][list]') as HTMLInputElement;
    assert.equal(input.value, root2, 'persisted path stays populated after disconnecting');

    // Now pick a different directory via Browse…: updates path input, persists, and loads immediately.
    browseHandler = async () => ({ supported: true, cancelled: false, path: root });
    await act(async () => button(m.container, 'Browse…')!.click());
    await waitUntil(() => m.sessions()[0].workspace?.path === root, 'workspace opened via Browse…');
    assert.equal(domWindow.localStorage.getItem('gemmavault_last_workspace_path'), root);

    // Unmount and remount (page reload / new session): persisted Browse… path is still restored.
    await m.unmount();
    m = await mount(baseSession());
    await waitUntil(() => !!button(m.container, 'Open project folder'), 'Open project folder after remount');
    await act(async () => button(m.container, 'Open project folder')!.click());
    input = m.container.querySelector('input[type="text"][list]') as HTMLInputElement;
    assert.equal(input.value, root, 'persisted Browse… path survives reload/remount');

    // Manual edit alters the persisted path without requiring blur when just saved, and stays across remount.
    await act(async () => typeInto(input, '/manual/custom/path'));
    assert.equal(domWindow.localStorage.getItem('gemmavault_last_workspace_path'), '/manual/custom/path');
    await m.unmount();
    m = await mount(baseSession());
    await waitUntil(() => !!button(m.container, 'Open project folder'), 'Open project folder after manual edit remount');
    await act(async () => button(m.container, 'Open project folder')!.click());
    input = m.container.querySelector('input[type="text"][list]') as HTMLInputElement;
    assert.equal(input.value, '/manual/custom/path', 'manually altered path persists until changed again');
  } finally {
    browseHandler = async () => ({ supported: false, cancelled: false, path: null });
    cancelBrowseHandler = () => false;
    domWindow.localStorage.removeItem('gemmavault_last_workspace_path');
    await m.unmount();
  }
});

test('Cancel while Browse dialog is open closes the popup and resets the Browse button state', async () => {
  const root = await makeProject();
  let cancelCalls = 0;
  let resolvePending: ((v: { supported: boolean; cancelled: boolean; path: string | null }) => void) | null = null;
  const m = await mount(baseSession());
  try {
    await waitUntil(() => !!button(m.container, 'Open project folder'), 'Open project folder button');
    await act(async () => button(m.container, 'Open project folder')!.click());

    cancelBrowseHandler = () => {
      cancelCalls += 1;
      resolvePending?.({ supported: true, cancelled: true, path: null });
      resolvePending = null;
      return true;
    };
    browseHandler = (_initialDir, signal) =>
      new Promise((resolve) => {
        resolvePending = resolve;
        signal?.addEventListener('abort', () => {
          resolve({ supported: true, cancelled: true, path: null });
        });
      });

    await act(async () => button(m.container, 'Browse…')!.click());
    await waitUntil(() => !!button(m.container, 'Choosing folder…'), 'Choosing folder… spinner shown');

    const cancelBtn = button(m.container, 'Cancel')!;
    assert.equal(cancelBtn.disabled, false, 'Cancel must stay enabled while folder dialog is open');

    await act(async () => cancelBtn.click());
    await waitUntil(() => !!button(m.container, 'Browse…'), 'Browse… button reset after Cancel');
    await waitUntil(() => cancelCalls >= 1, 'server browse-cancel invoked');
    assert.equal(button(m.container, 'Browse…')!.disabled, false, 'Browse… button is clickable again');
    assert.equal(m.container.querySelector('[role="alert"]'), null, 'cancelling browse does not show an error');
    assert.equal(m.sessions()[0].workspace, undefined, 'no workspace opened on cancel');

    // Subsequent Browse… opens a fresh folder cleanly; clicking Cancel while idle closes the form.
    browseHandler = async () => ({ supported: true, cancelled: false, path: root });
    await act(async () => button(m.container, 'Browse…')!.click());
    await waitUntil(() => m.sessions()[0].workspace?.path === root, 'Browse… works normally after cancel reset');
  } finally {
    browseHandler = async () => ({ supported: false, cancelled: false, path: null });
    cancelBrowseHandler = () => false;
    domWindow.localStorage.removeItem('gemmavault_last_workspace_path');
    await m.unmount();
  }
});

test('MentionPopup close button dismisses suggestions without deleting @ from the input', async () => {
  const root = await makeProject();
  const m = await mount(baseSession());
  try {
    await openWorkspaceThroughUi(m, root);
    const ta = textarea(m.container);

    // Typing "@pay" opens the mention suggestions popup.
    await act(async () => typeInto(ta, 'Contact @pay', 12));
    await waitUntil(
      () => !!m.container.querySelector('[role="listbox"] [role="option"]'),
      'mention suggestions to appear'
    );
    const closeBtn = button(m.container, /Close suggestions/);
    assert.ok(closeBtn, 'top-right close button is rendered');

    // Clicking the [x] button dismisses the popup while preserving "@pay" verbatim in the textarea.
    await act(async () => closeBtn.click());
    assert.equal(m.container.querySelector('[role="listbox"]'), null, 'popup closes on [x] click');
    assert.equal(ta.value, 'Contact @pay', 'the @ text remains untouched in the chat input');
    assert.equal(ta.getAttribute('aria-expanded'), 'false');

    // Continuing to type on the same dismissed @ token keeps the popup closed.
    await act(async () => typeInto(ta, 'Contact @payments', 17));
    await settle(180);
    assert.equal(m.container.querySelector('[role="listbox"]'), null, 'popup stays dismissed for the same @ token');

    // Typing a new @ token later in the same message reopens suggestions cleanly.
    const nextText = 'Contact @payments and @pay';
    await act(async () => typeInto(ta, nextText, nextText.length));
    await waitUntil(
      () => !!m.container.querySelector('[role="listbox"] [role="option"]'),
      'popup reopens for a new @ mention'
    );
  } finally {
    await m.unmount();
  }
});

test('Save All button in Gemma AI batches all chat snippets under one expandable tree node in SnippetsView', async () => {
  const initialSession: ChatSession = {
    id: 'chat-multi',
    projectId: 'p',
    title: 'Validation Helpers',
    createdAt: 1,
    updatedAt: 5,
    messages: [
      { id: 'u1', role: 'user', content: 'Write email validator', createdAt: 1 },
      {
        id: 'a1',
        role: 'assistant',
        model: 'gemma4:e4b',
        createdAt: 2,
        content: '```ts\nexport const isEmail = (v: string) => v.includes("@");\n```',
      },
      { id: 'u2', role: 'user', content: 'Write phone validator and test', createdAt: 3 },
      {
        id: 'a2',
        role: 'assistant',
        model: 'gemma4:e4b',
        createdAt: 4,
        content:
          '```ts\nexport const isPhone = (v: string) => v.length >= 7;\n```\n```ts\nconsole.log(isEmail("a@b.c"));\n```',
      },
    ],
  };

  let openedId: string | null = null;
  let savedSnippetsList: CodeSnippet[] = [];
  let seq = 0;
  const config: LocalRuntimeConfig = {
    kind: 'ollama',
    baseUrl: ollamaBase,
    selectedModel: 'gemma4:e4b',
    temperature: 0.2,
    maxTokens: 512,
    contextTokens: 16384,
    reasoning: 'off',
    systemPrompt: SYSTEM_PROMPT,
  };

  const Harness: React.FC = () => {
    const [sessions, setSessions] = useState<ChatSession[]>([initialSession]);
    const [snippets, setSnippets] = useState<CodeSnippet[]>([]);
    savedSnippetsList = snippets;
    return React.createElement(
      ConfirmProvider,
      null,
      React.createElement(GemmaAssistantPane, {
        sessions,
        activeSessionId: initialSession.id,
        onSelectSession: noop,
        onCreateSession: noop,
        onUpdateSession: async (s: ChatSession) => setSessions([s]),
        onDeleteSession: async () => {},
        snippets,
        docs: [],
        runtimeConfig: config,
        probe: { connected: true, transport: 'direct', models: [], recommendedModel: null },
        probing: false,
        onRescanRuntime: async () => {},
        onOpenRuntimeModal: noop,
        onSaveSnippetFromCode: async () => {},
        onSaveGeneratedSnippets: async () => [],
        onOpenSnippet: (id: string) => {
          openedId = id;
        },
        onSaveAllChatSnippets: async (
          session: ChatSession,
          opts?: { excludeMessageId?: string; messageId?: string; blockIndex?: number }
        ) => {
          const res = createSessionSnippetGroup({
            session,
            existingSnippets: snippets,
            targetProjectId: 'p',
            excludeMessageId: opts?.excludeMessageId,
            onlyMessageId: opts?.messageId,
            onlyBlockIndex: opts?.blockIndex,
            makeId: () => `batch-${++seq}`,
          });
          if (res.root && res.created.length > 0) {
            setSnippets((prev) =>
              res.rootCreated ? [res.root!, ...prev, ...res.created] : [...prev, ...res.created]
            );
            setSessions((prev) =>
              prev.map((s) =>
                s.id === session.id
                  ? {
                      ...s,
                      messages: s.messages.map((msg) =>
                        res.savedRefsByMessageId[msg.id]
                          ? { ...msg, savedSnippets: res.savedRefsByMessageId[msg.id] }
                          : msg
                      ),
                    }
                  : s
              )
            );
          }
          return {
            root: res.root,
            created: res.created,
            alreadySavedCount: res.alreadySavedCount,
          };
        },
        onClearQueuedPrompt: noop,
      })
    );
  };

  const container = domWindow.document.createElement('div') as unknown as HTMLElement;
  domWindow.document.body.appendChild(container as never);
  const root: Root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    const topButtons = Array.from(
      container.querySelectorAll('button[data-save-all-placement="top"]')
    ) as HTMLButtonElement[];
    const bottomButtons = Array.from(
      container.querySelectorAll('button[data-save-all-placement="bottom"]')
    ) as HTMLButtonElement[];
    assert.equal(topButtons.length, 2, 'each assistant message with code blocks has a top Save All button');
    assert.equal(bottomButtons.length, 2, 'each assistant message with code blocks has a bottom Save All button');
    assert.equal(
      button(container, 'Save All (3)'),
      undefined,
      'session header bar no longer shows a global Save All button'
    );
    assert.match(topButtons[0].textContent ?? '', /Save All \(1\)/);
    assert.match(bottomButtons[0].textContent ?? '', /Save All \(1\)/);
    assert.match(topButtons[1].textContent ?? '', /Save All \(2\)/);
    assert.match(bottomButtons[1].textContent ?? '', /Save All \(2\)/);

    const saveSnippetButtons = () =>
      Array.from(container.querySelectorAll('button')).filter(
        (b) => (b.textContent ?? '').trim() === 'Save Snippet'
      ) as HTMLButtonElement[];
    const savedBlockButtons = () =>
      Array.from(container.querySelectorAll('button')).filter(
        (b) => (b.textContent ?? '').trim() === 'Saved'
      ) as HTMLButtonElement[];

    assert.equal(saveSnippetButtons().length, 3, 'all 3 code blocks initially show Save Snippet');

    // Individual -> All sync on message a2 (2 blocks): save block 0 first.
    await act(async () => saveSnippetButtons()[1].click());
    await waitUntil(
      () => (topButtons[1].textContent ?? '').includes('Save All (1/2)'),
      'a2 top button updates to Save All (1/2)'
    );
    assert.match(bottomButtons[1].textContent ?? '', /Save All \(1\/2\)/, 'a2 bottom button stays in sync');
    assert.equal(savedBlockButtons().length, 1, 'saved individual block stays persistently Saved');
    assert.equal(saveSnippetButtons().length, 2, 'two blocks remain unsaved');
    assert.equal(savedSnippetsList.length, 2, '1 parent node + 1 child snippet created (no flat duplicate)');

    // Clicking the saved block button opens the saved child snippet instead of duplicating.
    const firstSavedChild = savedSnippetsList.find((s) => Boolean(s.parentId))!;
    await act(async () => savedBlockButtons()[0].click());
    assert.equal(openedId, firstSavedChild.id);
    assert.equal(savedSnippetsList.length, 2);

    // Save the second block of a2 individually -> both top & bottom buttons flip to Saved (2).
    await act(async () => saveSnippetButtons()[1].click());
    await waitUntil(
      () => (topButtons[1].textContent ?? '').includes('Saved (2)'),
      'a2 top button flips to Saved (2) after all its blocks are saved'
    );
    assert.match(bottomButtons[1].textContent ?? '', /Saved \(2\)/);
    assert.equal(savedBlockButtons().length, 2);
    assert.equal(savedSnippetsList.length, 3, '1 parent node + 2 children under same tree root');

    // All -> Individual sync on message a1 (1 block): clicking top Save All marks its block Saved.
    await act(async () => topButtons[0].click());
    await waitUntil(
      () => (topButtons[0].textContent ?? '').includes('Saved (1)'),
      'a1 top button flips to Saved (1)'
    );
    assert.match(bottomButtons[0].textContent ?? '', /Saved \(1\)/);
    assert.equal(saveSnippetButtons().length, 0, 'all code blocks show Saved');
    assert.equal(savedBlockButtons().length, 3, 'all 3 individual block buttons reflect Saved');
    assert.equal(savedSnippetsList.length, 4, '1 parent node + 3 child snippets saved (zero duplicates)');

    const groupRoot = savedSnippetsList.find((s) => !s.parentId)!;
    assert.equal(groupRoot.title, 'Validation Helpers');
    assert.equal(
      savedSnippetsList.filter((s) => s.parentId === groupRoot.id).length,
      3,
      'all 3 snippets share the same parent tree node'
    );
    assert.ok(
      textOf(container).includes('Saved to Snippets under "Validation Helpers"'),
      'saved lineage chips appear under assistant messages'
    );

    // Clicking Saved (2) navigates directly to the parent group node.
    openedId = null;
    await act(async () => bottomButtons[1].click());
    assert.equal(openedId, groupRoot.id);
  } finally {
    await act(async () => root.unmount());
  }

  // Verify the saved group renders as an expandable/collapsible tree node in SnippetsView.
  const svContainer = domWindow.document.createElement('div') as unknown as HTMLElement;
  domWindow.document.body.appendChild(svContainer as never);
  const svRoot: Root = createRoot(svContainer);
  try {
    await act(async () => {
      svRoot.render(
        React.createElement(
          ConfirmProvider,
          null,
          React.createElement(SnippetsView, {
            snippets: savedSnippetsList,
            projects: [
              {
                id: 'p',
                name: 'Project',
                description: '',
                defaultLanguage: 'typescript',
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            activeProjectId: 'all',
            onSaveSnippet: noop,
            onDeleteSnippet: async () => {},
            onSendToGemma: noop,
          })
        )
      );
    });

    const collapseBtn = button(svContainer, /Collapse Validation Helpers children/);
    assert.ok(collapseBtn, 'parent tree node shows collapse chevron');
    assert.equal(collapseBtn.getAttribute('aria-expanded'), 'true');
    assert.ok(svContainer.textContent?.includes('1/3 · TYPESCRIPT'));
    assert.ok(svContainer.textContent?.includes('3/3 · TYPESCRIPT'));

    // Collapsing hides child snippets from the tree list (sidebar aside).
    await act(async () => collapseBtn.click());
    const aside = svContainer.querySelector('aside')!;
    const expandBtn = button(svContainer, /Expand Validation Helpers children/);
    assert.ok(expandBtn, 'chevron flips to Expand after collapsing');
    assert.equal(expandBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(aside.textContent?.includes('1/3 · TYPESCRIPT'), false, 'children are hidden when collapsed');

    // Expanding shows them again.
    await act(async () => expandBtn.click());
    assert.ok(aside.textContent?.includes('1/3 · TYPESCRIPT'), 'children reappear when expanded');
  } finally {
    await act(async () => svRoot.unmount());
  }
});

test('Retry recovers an unanswered user prompt and Regenerate stores v1/v2 versions on the same chat turn', async () => {
  chatCalls.length = 0;
  const prevFetch = globalThis.fetch;
  let replyCount = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/api/chat') && url.startsWith(ollamaBase)) {
      replyCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}'));
      chatCalls.push({ messages: body.messages, options: body.options });
      if (replyCount === 3) {
        return new Response('runtime busy', { status: 503 });
      }
      const text =
        replyCount === 1
          ? 'First PHP courseware version (v1).'
          : 'Second improved PHP courseware version (v2).';
      const payload =
        JSON.stringify({
          message: { role: 'assistant', content: text },
          done: true,
          eval_count: 10,
          eval_duration: 1e8,
        }) + '\n';
      return new Response(payload, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    return prevFetch(input, init);
  }) as typeof fetch;

  const unansweredSession = baseSession({
    messages: [
      { id: 'w', role: 'assistant', content: 'Ready.', createdAt: 1 },
      {
        id: 'u-stuck',
        role: 'user',
        content: 'Write comprehensive PHP codes for SRJK(C) learning courseware',
        createdAt: 2,
      },
    ],
  });

  const m = await mount(unansweredSession);
  try {
    // Unanswered user prompt renders an inline Retry button.
    const retryUnanswered = button(m.container, /Retry this prompt/);
    assert.ok(retryUnanswered, 'Retry button appears on unanswered user message');
    assert.ok(textOf(m.container).includes('No response received yet'));

    // First retry answers in place without duplicating the user message.
    await act(async () => retryUnanswered.click());
    await waitUntil(
      () => textOf(m.container).includes('First PHP courseware version (v1).'),
      'first retried response to render'
    );
    assert.equal(
      m.sessions()[0].messages.filter((msg) => msg.role === 'user').length,
      1,
      'user message is not duplicated on retry'
    );
    assert.equal(m.sessions()[0].messages.length, 3);

    // Regenerate saves v2 alongside v1 on the same assistant message, with Retry at both top & bottom.
    const topRetryV2 = m.container.querySelector('button[data-retry-placement="top"]') as HTMLButtonElement | null;
    const bottomRetryV2 = m.container.querySelector('button[data-retry-placement="bottom"]') as HTMLButtonElement | null;
    assert.ok(topRetryV2, 'Retry (v2) button is shown at the top of the answered assistant turn');
    assert.ok(bottomRetryV2, 'Retry (v2) button is shown at the bottom of the answered assistant turn');
    assert.match(topRetryV2.textContent ?? '', /Retry \(v2\)/);
    assert.match(bottomRetryV2.textContent ?? '', /Retry \(v2\)/);
    await act(async () => bottomRetryV2.click());
    await waitUntil(
      () => textOf(m.container).includes('Second improved PHP courseware version (v2).'),
      'second regenerated response to render'
    );
    assert.ok(textOf(m.container).includes('v2/2'), 'version indicator shows v2/2');

    // Switching back shows v1/2; switching forward restores v2/2.
    await act(async () => button(m.container, /Previous response version/)!.click());
    assert.ok(textOf(m.container).includes('v1/2'));
    assert.ok(textOf(m.container).includes('First PHP courseware version (v1).'));

    await act(async () => button(m.container, /Next response version/)!.click());
    assert.ok(textOf(m.container).includes('v2/2'));
    assert.ok(textOf(m.container).includes('Second improved PHP courseware version (v2).'));

    // Failed Retry (v3) keeps both v1 and v2 intact and shows the error banner.
    const topRetryV3 = m.container.querySelector('button[data-retry-placement="top"]') as HTMLButtonElement;
    const bottomRetryV3 = m.container.querySelector('button[data-retry-placement="bottom"]') as HTMLButtonElement;
    assert.match(topRetryV3.textContent ?? '', /Retry \(v3\)/);
    assert.match(bottomRetryV3.textContent ?? '', /Retry \(v3\)/);
    await act(async () => topRetryV3.click());
    await waitUntil(() => Boolean(m.container.querySelector('[role="alert"]')), 'error banner shown');
    assert.ok(textOf(m.container).includes('v2/2'), 'existing versions preserved on failure');
    assert.ok(textOf(m.container).includes('Second improved PHP courseware version (v2).'));
    assert.equal(m.sessions()[0].messages[2].versions?.length, 2);
  } finally {
    globalThis.fetch = prevFetch;
    await m.unmount();
  }
});

test('Live progressing status bar stays visible before first token and while streaming, and reports progress to parent', async () => {
  const prevFetch = globalThis.fetch;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const encoder = new TextEncoder();

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/api/chat') && url.startsWith(ollamaBase)) {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          streamController = controller;
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    return prevFetch(input);
  }) as typeof fetch;

  const progressUpdates: Array<{ active: true; label: string; waitSeconds: number; sessionId: string | null } | null> = [];
  const config: LocalRuntimeConfig = {
    kind: 'ollama',
    baseUrl: ollamaBase,
    selectedModel: 'gemma4:e4b',
    temperature: 0.2,
    maxTokens: 512,
    contextTokens: 16384,
    reasoning: 'off',
    systemPrompt: SYSTEM_PROMPT,
  };
  const session = baseSession({
    id: 'chat-progress',
    messages: [{ id: 'w', role: 'assistant', content: 'Ready.', createdAt: 1 }],
  });

  const Harness: React.FC = () => {
    const [sessions, setSessions] = useState<ChatSession[]>([session]);
    return React.createElement(
      ConfirmProvider,
      null,
      React.createElement(GemmaAssistantPane, {
        sessions,
        activeSessionId: session.id,
        onSelectSession: noop,
        onCreateSession: noop,
        onUpdateSession: async (s: ChatSession) => setSessions([s]),
        onDeleteSession: async () => {},
        snippets: [],
        docs: [],
        runtimeConfig: config,
        probe: { connected: true, transport: 'direct', models: [], recommendedModel: null },
        probing: false,
        onRescanRuntime: async () => {},
        onOpenRuntimeModal: noop,
        onSaveSnippetFromCode: async () => {},
        onSaveGeneratedSnippets: async () => [],
        onClearQueuedPrompt: noop,
        onGeneratingChange: (status) => progressUpdates.push(status),
      })
    );
  };

  const container = domWindow.document.createElement('div') as unknown as HTMLElement;
  domWindow.document.body.appendChild(container as never);
  const root: Root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(Harness));
    });

    const ta = container.querySelector('textarea') as HTMLTextAreaElement;
    await act(async () => typeInto(ta, 'Explain streaming progress bars', 31));
    await act(async () => button(container, /Send prompt/)!.click());

    // Pre-token phase: both composer bar and inline assistant card show animated progressbar.
    await waitUntil(
      () => Boolean(container.querySelector('[data-testid="generation-progress-bar"]')),
      'generation progress bar visible while loading model'
    );
    assert.ok(
      container.querySelectorAll('[role="progressbar"][aria-label*="generation" i]').length >= 2,
      'both inline card and composer render active progressbar before first token'
    );
    assert.ok(
      button(container.querySelector('[data-testid="generation-progress-bar"]') as HTMLElement, 'View live response'),
      'bottom composer progress bar displays View live response button'
    );
    assert.match(textOf(container), /Loading model into memory…/);
    assert.ok(
      progressUpdates.some((u) => u?.active && u.sessionId === 'chat-progress'),
      'onGeneratingChange reports active session generation'
    );

    // Push first token chunk -> status bar must STAY visible while streaming continues.
    await act(async () => {
      streamController!.enqueue(
        encoder.encode(
          JSON.stringify({ message: { role: 'assistant', content: 'Streaming answer part 1. ' } }) + '\n'
        )
      );
    });
    await waitUntil(
      () => textOf(container).includes('Streaming answer part 1.'),
      'first streamed token renders'
    );
    const liveBar = container.querySelector('[data-testid="generation-progress-bar"]') as HTMLElement | null;
    assert.ok(liveBar, 'composer progress bar remains visible while tokens stream');
    const viewLiveBtn = button(liveBar, 'View live response');
    assert.ok(viewLiveBtn, 'View live response button remains available while streaming');
    let scrolledToEnd = false;
    const origScrollIntoView = domWindow.Element.prototype.scrollIntoView;
    domWindow.Element.prototype.scrollIntoView = function () {
      scrolledToEnd = true;
    };
    try {
      await act(async () => viewLiveBtn.click());
    } finally {
      domWindow.Element.prototype.scrollIntoView = origScrollIntoView;
    }
    assert.equal(scrolledToEnd, true, 'clicking View live response scrolls to the active response');
    assert.ok(
      container.querySelectorAll('[role="progressbar"][aria-label*="generation" i]').length >= 2,
      'inline streaming card keeps its progressbar even after tokens start arriving'
    );
    assert.match(textOf(container), /Generating response…/);

    // Complete stream -> progress bars clear cleanly and final content stays.
    await act(async () => {
      streamController!.enqueue(
        encoder.encode(
          JSON.stringify({
            message: { role: 'assistant', content: 'Done!' },
            done: true,
            eval_count: 12,
            eval_duration: 1e8,
          }) + '\n'
        )
      );
      streamController!.close();
    });
    await waitUntil(
      () => !container.querySelector('[data-testid="generation-progress-bar"]'),
      'progress bar clears after generation finishes'
    );
    assert.ok(textOf(container).includes('Streaming answer part 1. Done!'));
    assert.equal(progressUpdates[progressUpdates.length - 1], null, 'onGeneratingChange resets to null');
  } finally {
    globalThis.fetch = prevFetch;
    await act(async () => root.unmount());
  }
});
