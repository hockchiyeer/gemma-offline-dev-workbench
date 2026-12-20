import { closeDom, domWindow, textOf, typeInto } from './support/domEnv.ts';
import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import React, { act, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { ConfirmProvider } from '../src/components/ConfirmDialog.tsx';
import { GemmaAssistantPane } from '../src/components/GemmaAssistantPane.tsx';
import { BACKGROUND_NOTE, GenerationProgress, phaseLabel, type GenerationPhase } from '../src/components/GenerationProgress.tsx';
import { KeepAlive } from '../src/components/KeepAlive.tsx';
import { NavActivityDot } from '../src/components/NavActivityDot.tsx';
import { useBackgroundActivity } from '../src/lib/useBackgroundActivity.ts';
import { useUnloadGuard } from '../src/lib/useUnloadGuard.ts';
import type { ChatSession, LocalRuntimeConfig } from '../src/types/vault.ts';

const ssr = (el: React.ReactElement) => renderToStaticMarkup(el);
const PHASES: GenerationPhase[] = ['reading', 'condensing', 'loading', 'thinking', 'writing'];
const count = (html: string, needle: string) => html.split(needle).length - 1;

// ---------------------------------------------------------------------------------------------
// 1. The indicator itself
// ---------------------------------------------------------------------------------------------

test('GenerationProgress (full): every phase has its own label, a live status, a sweep bar and a step tracker', () => {
  const labels = new Set<string>();
  for (const phase of PHASES) {
    const html = ssr(React.createElement(GenerationProgress, { phase, seconds: 7 }));
    const label = phaseLabel(phase);
    labels.add(label);
    assert.ok(html.includes(`data-phase="${phase}"`), phase);
    assert.ok(html.includes(`>${label}…<`), `label for ${phase}`);
    assert.equal(count(html, 'role="status"'), 1, 'exactly one live region (the ticking seconds are hidden from screen readers)');
    assert.ok(html.includes('gv-indeterminate-bar'), 'animated sweep');
    assert.ok(html.includes('motion-reduce:animate-none'), 'respects reduced motion');
    assert.ok(/aria-hidden="true">7s</.test(html), 'elapsed seconds shown, but not announced every second');
    assert.ok(html.includes(BACKGROUND_NOTE), 'tells the user they may navigate away');
  }
  assert.equal(labels.size, PHASES.length, 'labels are all distinct');
});

test('GenerationProgress (full): the step tracker shows what is done, what is active and what is still ahead', () => {
  const states = (phase: GenerationPhase) => {
    const html = ssr(React.createElement(GenerationProgress, { phase, seconds: 0 }));
    return [...html.matchAll(/data-step-state="(\w+)"/g)].map((m) => m[1]);
  };
  assert.deepEqual(states('reading'), ['active', 'pending', 'pending', 'pending']);
  assert.deepEqual(states('condensing'), ['active', 'pending', 'pending', 'pending']);
  assert.deepEqual(states('loading'), ['done', 'active', 'pending', 'pending']);
  assert.deepEqual(states('thinking'), ['done', 'done', 'active', 'pending']);
  assert.deepEqual(states('writing'), ['done', 'done', 'done', 'active']);
  const html = ssr(React.createElement(GenerationProgress, { phase: 'thinking', seconds: 0 }));
  assert.equal(count(html, 'aria-current="step"'), 1);
});

test('GenerationProgress: wording follows the context (reasoning off, slow first load, long thinking)', () => {
  assert.equal(phaseLabel('thinking', true), 'Thinking it through');
  assert.equal(phaseLabel('thinking', false), 'Preparing the answer');
  assert.match(ssr(React.createElement(GenerationProgress, { phase: 'loading', seconds: 3 })), /can take a minute/);
  assert.match(ssr(React.createElement(GenerationProgress, { phase: 'thinking', seconds: 3 })), /slow on a CPU/);
  assert.ok(!/can take a minute/.test(ssr(React.createElement(GenerationProgress, { phase: 'writing', seconds: 3 }))));
  assert.match(ssr(React.createElement(GenerationProgress, { phase: 'thinking', seconds: 3, reasoning: false })), /Preparing the answer…/);
});

test('GenerationProgress: the compact line and the top bar are lighter, and the bar is purely decorative', () => {
  const compact = ssr(React.createElement(GenerationProgress, { phase: 'writing', seconds: 12, variant: 'compact' }));
  assert.ok(compact.includes('Writing the answer…') && compact.includes('gv-indeterminate-bar'));
  assert.ok(!compact.includes(BACKGROUND_NOTE) && !compact.includes('data-step-state'));
  assert.equal(count(compact, 'role="status"'), 1);

  const bar = ssr(React.createElement(GenerationProgress, { phase: 'thinking', seconds: 1, variant: 'bar' }));
  assert.ok(bar.includes('data-testid="generation-bar"') && bar.includes('gv-indeterminate-bar'));
  assert.ok(!bar.includes('role="status"') && bar.includes('aria-hidden="true"'), 'decorative: the label is announced elsewhere');
  assert.ok(bar.includes('pointer-events-none'), 'never blocks clicks');
});

test('NavActivityDot: pulsing while working, solid when finished, each with a screen-reader label', () => {
  const working = ssr(React.createElement(NavActivityDot, { state: 'working' }));
  assert.ok(working.includes('animate-ping') && working.includes('motion-reduce:animate-none'));
  assert.match(working, /Gemma is working in the background/);
  const ready = ssr(React.createElement(NavActivityDot, { state: 'ready' }));
  assert.ok(!ready.includes('animate-ping'));
  assert.match(ready, /Gemma finished answering/);
});

// ---------------------------------------------------------------------------------------------
// 2. Navigation no longer cancels the answer
// ---------------------------------------------------------------------------------------------

async function render(el: React.ReactElement) {
  const container = domWindow.document.createElement('div') as unknown as HTMLElement;
  domWindow.document.body.appendChild(container as never);
  const root = createRoot(container);
  await act(async () => root.render(el));
  return {
    container,
    rerender: (next: React.ReactElement) => act(async () => root.render(next)),
    unmount: () => act(async () => root.unmount()),
  };
}

test('KeepAlive: mounts on first visit, then keeps children (and their running work) alive while hidden', async () => {
  const log = { mounts: 0, unmounts: 0, ticks: 0 };
  const Child: React.FC = () => {
    const [n, setN] = useState(0);
    useEffect(() => {
      log.mounts++;
      const t = setInterval(() => {
        log.ticks++;
        setN((x) => x + 1);
      }, 15);
      return () => {
        log.unmounts++;
        clearInterval(t);
      };
    }, []);
    return React.createElement('span', { 'data-testid': 'child' }, `count:${n}`);
  };
  const page = (active: boolean) => React.createElement(KeepAlive, { active }, React.createElement(Child));

  const r = await render(page(false));
  assert.equal(r.container.querySelector('[data-testid="child"]'), null, 'nothing is mounted before the first visit');
  assert.equal(log.mounts, 0);

  await r.rerender(page(true));
  const childEl = r.container.querySelector('[data-testid="child"]');
  assert.ok(childEl);
  assert.equal(r.container.querySelector('[data-keep-alive]')!.getAttribute('data-keep-alive'), 'active');

  await r.rerender(page(false)); // navigate away
  const wrapper = r.container.querySelector('[data-keep-alive]')!;
  assert.equal(wrapper.getAttribute('data-keep-alive'), 'hidden');
  assert.ok(wrapper.className.includes('hidden'), 'taken out of layout and the accessibility tree');
  assert.equal(log.unmounts, 0, 'navigating away does not unmount (so nothing is aborted)');

  const ticksAtLeave = log.ticks;
  await act(async () => {
    await new Promise((res) => setTimeout(res, 120));
  });
  assert.ok(log.ticks > ticksAtLeave + 3, 'work keeps running while the page is hidden');

  await r.rerender(page(true)); // come back
  assert.equal(r.container.querySelector('[data-testid="child"]'), childEl, 'the very same element: state, scroll and drafts survive');
  assert.equal(log.mounts, 1);
  await r.unmount();
  assert.equal(log.unmounts, 1, 'a real unmount still cleans up');
});

test('useUnloadGuard: asks for confirmation to reload or close only while work is running, and cleans up', async () => {
  const Probe: React.FC<{ active: boolean }> = ({ active }) => {
    useUnloadGuard(active);
    return null;
  };
  const fire = () => {
    const ev = new domWindow.Event('beforeunload', { cancelable: true }) as unknown as Event;
    domWindow.dispatchEvent(ev as never);
    return ev.defaultPrevented;
  };
  const r = await render(React.createElement(Probe, { active: false }));
  assert.equal(fire(), false, 'no prompt when nothing is running');
  await r.rerender(React.createElement(Probe, { active: true }));
  assert.equal(fire(), true, 'prompt while an answer is being generated');
  await r.rerender(React.createElement(Probe, { active: false }));
  assert.equal(fire(), false, 'prompt goes away when the answer is done');
  await r.rerender(React.createElement(Probe, { active: true }));
  await r.unmount();
  assert.equal(fire(), false, 'listener removed on unmount');
});

test('useBackgroundActivity: "ready" appears only when work finishes while the user is elsewhere', async () => {
  let api!: ReturnType<typeof useBackgroundActivity>;
  const Probe: React.FC<{ onPage: boolean }> = ({ onPage }) => {
    api = useBackgroundActivity(onPage);
    return null;
  };
  const r = await render(React.createElement(Probe, { onPage: true }));
  assert.deepEqual([api.busy, api.ready], [false, false]);

  // finished while watching: nothing to announce
  await act(async () => api.report(true));
  assert.equal(api.busy, true);
  await act(async () => api.report(false));
  assert.deepEqual([api.busy, api.ready], [false, false]);

  // finished while away: ready, until the user comes back
  await act(async () => api.report(true));
  await r.rerender(React.createElement(Probe, { onPage: false }));
  assert.equal(api.busy, true, 'still busy in the background');
  await act(async () => api.report(false));
  assert.deepEqual([api.busy, api.ready], [false, true]);
  await r.rerender(React.createElement(Probe, { onPage: true }));
  assert.equal(api.ready, false, 'returning clears the badge');

  // away and back before it finishes, then it finishes on the page: no badge
  await r.rerender(React.createElement(Probe, { onPage: false }));
  await act(async () => api.report(true));
  await r.rerender(React.createElement(Probe, { onPage: true }));
  await act(async () => api.report(false));
  assert.equal(api.ready, false);

  // an idle report with no preceding work must not look like a completion
  await r.rerender(React.createElement(Probe, { onPage: false }));
  await act(async () => api.report(false));
  assert.equal(api.ready, false);
  await r.unmount();
});

// ---------------------------------------------------------------------------------------------
// 3. End to end: a slow streamed answer, with navigation in the middle
// ---------------------------------------------------------------------------------------------

const FINAL_TEXT = 'Second part.';
let ollama: http.Server;
let ollamaBase = '';
let streamsStarted = 0;
const realFetch = globalThis.fetch;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

before(async () => {
  ollama = http.createServer((req, res) => {
    req.resume();
    req.on('end', async () => {
      if (req.url !== '/api/chat') {
        res.writeHead(404).end();
        return;
      }
      streamsStarted++;
      const send = (obj: object) => {
        if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(obj)}\n`);
      };
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      await sleep(450); // "loading the model"
      send({ message: { role: 'assistant', thinking: 'Considering the request.' }, done: false });
      await sleep(550); // "thinking"
      send({ message: { role: 'assistant', content: 'First part. ' }, done: false });
      await sleep(550); // "writing"
      send({ message: { role: 'assistant', content: FINAL_TEXT }, done: false });
      await sleep(150);
      if (!res.destroyed && !res.writableEnded) res.end(`${JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' })}\n`);
    });
  });
  await new Promise<void>((r) => ollama.listen(0, '127.0.0.1', r));
  ollamaBase = `http://127.0.0.1:${(ollama.address() as { port: number }).port}`;
  // Relative app URLs (workspace probe) have no server here: fail them fast like an offline app would.
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return url.startsWith('/') ? Promise.reject(new Error('no app server in this test')) : realFetch(url, init);
  }) as typeof fetch;
});

after(async () => {
  globalThis.fetch = realFetch;
  await new Promise<void>((r) => ollama.close(() => r()));
  await closeDom();
});

const config = (): LocalRuntimeConfig => ({
  kind: 'ollama',
  baseUrl: ollamaBase,
  selectedModel: 'gemma4:e4b',
  temperature: 0.2,
  maxTokens: 512,
  contextTokens: 16384,
  reasoning: 'auto',
  systemPrompt: 'You are helpful.',
});

const baseSession = (): ChatSession => ({ id: 'chat-1', projectId: 'p', title: 'Chat', createdAt: 1, updatedAt: 1, messages: [] });

interface Harness {
  container: HTMLElement;
  sessions: () => ChatSession[];
  setActive: (v: boolean) => Promise<void>;
  /** Last status the pane reported to the app shell (null when idle). */
  status: () => { active: true; label: string; waitSeconds: number; sessionId: string | null } | null;
  calls: Array<boolean>;
  unmount: () => Promise<void>;
}

/**
 * The pane wrapped the way App wraps it: `keepMounted` true = hidden with CSS while another tab is
 * open (the pane stays mounted); false = the old conditional mount that discards it.
 */
async function mountPane(keepMounted: boolean): Promise<Harness> {
  let latest: ChatSession[] = [baseSession()];
  let setActiveFn: (v: boolean) => void = () => {};
  let status: Harness['status'] extends () => infer R ? R : never = null;
  const calls: boolean[] = [];
  const App: React.FC = () => {
    const [sessions, setSessions] = useState<ChatSession[]>([baseSession()]);
    const [active, setActive] = useState(true);
    latest = sessions;
    setActiveFn = setActive;
    const onGeneratingChange = React.useCallback((s: typeof status) => {
      status = s;
      calls.push(s !== null);
    }, []);
    const pane = React.createElement(GemmaAssistantPane, {
      sessions,
      activeSessionId: 'chat-1',
      onSelectSession: () => {},
      onCreateSession: () => {},
      onUpdateSession: async (s: ChatSession) => {
        setSessions((prev) => prev.map((x) => (x.id === s.id ? s : x)));
      },
      onDeleteSession: async () => {},
      snippets: [],
      docs: [],
      runtimeConfig: config(),
      probe: { connected: true, transport: 'direct', models: [], recommendedModel: null },
      probing: false,
      onRescanRuntime: async () => {},
      onOpenRuntimeModal: () => {},
      onSaveSnippetFromCode: async () => {},
      onSaveGeneratedSnippets: async () => [],
      onClearQueuedPrompt: () => {},
      onGeneratingChange,
    } as never);
    return React.createElement(
      ConfirmProvider,
      null,
      keepMounted
        ? React.createElement('div', { 'data-testid': 'pane-wrap', className: active ? 'h-full' : 'hidden' }, pane)
        : active
          ? pane
          : React.createElement('div', { 'data-testid': 'other-page' }, 'Other page')
    );
  };
  const r = await render(React.createElement(App));
  return {
    container: r.container,
    sessions: () => latest,
    setActive: (v) => act(async () => setActiveFn(v)),
    status: () => status,
    calls,
    unmount: r.unmount,
  };
}

async function settle(ms = 30) {
  await act(async () => {
    await sleep(ms);
  });
}
async function waitUntil(cond: () => boolean, what: string, ms = 6000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for: ${what}`);
    await settle(25);
  }
}
const sendButton = (c: HTMLElement) => c.querySelector('button[aria-label="Send prompt to local Gemma"]') as HTMLButtonElement | null;
const statusBar = (c: HTMLElement) => c.querySelector('[data-testid="generation-progress-bar"]') as HTMLElement | null;
const replyStored = (h: Harness) => h.sessions()[0].messages.some((m) => m.role === 'assistant' && m.content.includes(FINAL_TEXT));

async function ask(h: Harness, text: string) {
  const ta = h.container.querySelector('textarea') as HTMLTextAreaElement;
  await act(async () => typeInto(ta, text));
  await act(async () => sendButton(h.container)!.click());
}

test('while the model works, the composer shows a live status bar with elapsed time and View live response, and clears when done', async () => {
  const h = await mountPane(true);
  try {
    assert.equal(statusBar(h.container), null, 'nothing is shown while idle');
    assert.equal(h.status(), null);

    await ask(h, 'Explain retries');

    await waitUntil(() => !!statusBar(h.container), 'the status bar to appear on send');
    const bar = statusBar(h.container)!;
    assert.match(textOf(bar), /\d+s/, 'elapsed time is shown beside the status label');
    assert.match(textOf(bar), /View live response/);
    assert.ok(bar.querySelector('[role="progressbar"]'), 'an animated progress bar is rendered');
    assert.ok(bar.querySelector('.animate-spin'), 'with a spinner while work is in progress');
    assert.ok(h.container.querySelector('button[aria-label="Stop generation"]'), 'the Stop button is there');
    await waitUntil(() => h.status() !== null, 'the shell to be told work started');
    assert.equal(h.status()!.active, true);
    assert.equal(h.status()!.sessionId, 'chat-1');

    await waitUntil(() => /First part\./.test(textOf(h.container)), 'text to stream in');
    assert.ok(statusBar(h.container), 'the bar stays visible throughout streaming');

    await waitUntil(() => replyStored(h), 'the reply to be saved');
    await waitUntil(() => statusBar(h.container) === null, 'the status bar to clear');
    assert.equal(h.container.querySelector('button[aria-label="Stop generation"]'), null);
    assert.ok(h.calls.includes(true), 'the shell was told work started');
    assert.equal(h.calls[h.calls.length - 1], false, 'the shell is told when work starts and when it ends');
    assert.equal(h.status(), null);
  } finally {
    await h.unmount();
  }
});

test('hiding the pane mid-answer does not cancel it: the answer completes in the background and the shell is kept informed', async () => {
  const before = streamsStarted;
  const h = await mountPane(true);
  try {
    await ask(h, 'Explain retries');
    await waitUntil(() => !!statusBar(h.container), 'the status bar');
    const textareaBefore = h.container.querySelector('textarea');
    await waitUntil(() => h.status() !== null, 'the shell to be told work started');

    await h.setActive(false); // user clicks another tab
    assert.equal(h.container.querySelector('[data-testid="pane-wrap"]')!.className, 'hidden');
    assert.notEqual(h.status(), null, 'still reported as working while away');
    assert.equal(replyStored(h), false, 'not finished yet');

    await waitUntil(() => replyStored(h), 'the reply to arrive while the pane is hidden');
    const reply = h.sessions()[0].messages.find((m) => m.role === 'assistant')!;
    assert.match(reply.content, /First part\. Second part\./, 'the complete answer, not a truncated one');
    assert.equal(streamsStarted, before + 1, 'one request, not restarted');
    await waitUntil(() => h.status() === null, 'the shell to be told work finished');

    await h.setActive(true); // user comes back
    assert.equal(h.container.querySelector('textarea'), textareaBefore, 'the pane was never rebuilt');
    assert.match(textOf(h.container), /First part\. Second part\./);
    assert.equal(statusBar(h.container), null);
  } finally {
    await h.unmount();
  }
});

test('control: with the old conditional mount, leaving the page mid-answer loses the answer (what keeping it mounted prevents)', async () => {
  const h = await mountPane(false);
  try {
    await ask(h, 'Explain retries');
    await waitUntil(() => !!statusBar(h.container), 'the status bar');
    await h.setActive(false);
    assert.ok(h.container.querySelector('[data-testid="other-page"]'));
    await act(async () => {
      await sleep(1800); // longer than the rest of the fake stream
    });
    assert.equal(replyStored(h), false, 'the request was aborted when the page unmounted');
  } finally {
    await h.unmount();
  }
});
