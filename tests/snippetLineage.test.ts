import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildSnippetTree,
  CHAT_GROUP_TAG,
  createChildSnippets,
  createSessionSnippetGroup,
  extractFencedCodeBlocks,
  extractSessionCodeBlocks,
  getMessageSnippetStats,
  getSessionSnippetStats,
  inferActionKindFromPrompt,
} from '../src/lib/snippetLineage.ts';
import type { ChatSession, CodeSnippet } from '../src/types/vault.ts';

function makeSnippet(overrides: Partial<CodeSnippet> & { id: string; title: string }): CodeSnippet {
  return {
    projectId: 'proj-core',
    language: 'typescript',
    code: 'export const x = 1;',
    notes: '',
    tags: ['core'],
    favorite: false,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

test('extractFencedCodeBlocks parses single, multiple, and nested fences while ignoring empty blocks', () => {
  const md = [
    'Here is the expanded solution:',
    '',
    '```ts',
    'export function add(a: number, b: number): number {',
    '  return a + b;',
    '}',
    '```',
    '',
    '```python',
    '   ',
    '```',
    '',
    'And the usage test:',
    '````typescript',
    'console.log(add(2, 3));',
    '````',
  ].join('\n');

  const blocks = extractFencedCodeBlocks(md);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].language, 'typescript');
  assert.match(blocks[0].code, /return a \+ b;/);
  assert.equal(blocks[1].language, 'typescript');
  assert.equal(blocks[1].code, 'console.log(add(2, 3));');
});

test('createChildSnippets generates single or multiple traceable children beneath parent', () => {
  const parent = makeSnippet({
    id: 'snip-root',
    title: 'WebCrypto Sealed Payload',
    version: 1,
    tags: ['crypto'],
  });

  const blocks = extractFencedCodeBlocks([
    '```typescript\nexport function fixed() { return true; }\n```',
    '```typescript\nassert(fixed() === true);\n```',
  ].join('\n\n'));

  let seq = 0;
  const children = createChildSnippets({
    parent,
    blocks,
    actionKind: 'unit-tests',
    prompt: 'Write comprehensive unit tests',
    model: 'gemma4:e4b',
    now: 5000,
    makeId: () => `snip-child-${++seq}`,
  });

  assert.equal(children.length, 2);
  assert.equal(children[0].parentId, 'snip-root');
  assert.equal(children[1].parentId, 'snip-root');
  assert.equal(children[0].version, 2);
  assert.equal(children[1].version, 2);
  assert.equal(children[0].derivedAction, 'unit-tests');
  assert.equal(children[0].title, 'v2 Unit Tests (1/2) · WebCrypto Sealed Payload');
  assert.equal(children[1].title, 'v2 Unit Tests (2/2) · WebCrypto Sealed Payload');
  assert.ok(children[0].tags.includes('crypto'));
  assert.ok(children[0].tags.includes('unit-tests'));
  assert.match(children[0].notes, /Derived via Unit Tests from "WebCrypto Sealed Payload" \(v1\)/);
  assert.match(children[0].notes, /Model: gemma4:e4b/);
});

test('createChildSnippets preserves parent language when fence omits language and increments nested versions', () => {
  const child = makeSnippet({
    id: 'snip-child',
    parentId: 'snip-root',
    title: 'v2 Refactor · SQLite Writer',
    language: 'python',
    version: 2,
    derivedAction: 'refactor',
  });

  const blocks = extractFencedCodeBlocks('```\ndef expanded_writer():\n    pass\n```');
  const grandchildren = createChildSnippets({
    parent: child,
    blocks,
    actionKind: 'expand',
    prompt: 'Expand stub',
    now: 9000,
    makeId: () => 'snip-grandchild',
  });

  assert.equal(grandchildren.length, 1);
  assert.equal(grandchildren[0].parentId, 'snip-child');
  assert.equal(grandchildren[0].version, 3);
  assert.equal(grandchildren[0].language, 'python');
  assert.equal(grandchildren[0].title, 'v3 Expand · SQLite Writer');
  assert.match(grandchildren[0].notes, /from "v2 Refactor · SQLite Writer" \(v2\)/);
});

test('buildSnippetTree nests children chronologically beneath parents and handles filtered orphans safely', () => {
  const root1 = makeSnippet({ id: 'r1', title: 'Root One', createdAt: 100 });
  const root2 = makeSnippet({ id: 'r2', title: 'Root Two', createdAt: 200 });
  const c1 = makeSnippet({ id: 'c1', parentId: 'r1', title: 'Child 1', version: 2, createdAt: 300 });
  const c2 = makeSnippet({ id: 'c2', parentId: 'r1', title: 'Child 2', version: 2, createdAt: 250 });
  const g1 = makeSnippet({ id: 'g1', parentId: 'c2', title: 'Grandchild 1', version: 3, createdAt: 400 });

  const all = [root1, c1, c2, g1, root2];
  const tree = buildSnippetTree(all, all);

  assert.deepEqual(
    tree.map((n) => [n.snippet.id, n.depth, n.childCount]),
    [
      ['r1', 0, 2],
      ['c2', 1, 1],
      ['g1', 2, 0],
      ['c1', 1, 0],
      ['r2', 0, 0],
    ]
  );

  // Filtered view where parent r1 is excluded promotes direct child while preserving parentTitle
  const filteredTree = buildSnippetTree([c2, g1], all);
  assert.deepEqual(
    filteredTree.map((n) => [n.snippet.id, n.depth, n.parentTitle]),
    [
      ['c2', 0, 'Root One'],
      ['g1', 1, 'Child 2'],
    ]
  );
});

test('inferActionKindFromPrompt detects all snippet actions', () => {
  assert.equal(inferActionKindFromPrompt('Explain how this snippet works step-by-step'), 'explain');
  assert.equal(inferActionKindFromPrompt('Audit this snippet for potential bugs'), 'debug');
  assert.equal(inferActionKindFromPrompt('Refactor this snippet for clarity'), 'refactor');
  assert.equal(inferActionKindFromPrompt('Implement or expand this snippet based on comments'), 'expand');
  assert.equal(inferActionKindFromPrompt('Write comprehensive unit tests'), 'unit-tests');
  assert.equal(inferActionKindFromPrompt('Translate this into another idiom', 'expand'), 'expand');
  assert.equal(inferActionKindFromPrompt('Make it asynchronous'), 'chat');
});

test('extractSessionCodeBlocks collects closed blocks across messages and skips excluded streaming message', () => {
  const session: ChatSession = {
    id: 'chat-1',
    projectId: 'proj-core',
    title: 'Retry Architecture',
    createdAt: 100,
    updatedAt: 500,
    messages: [
      { id: 'u1', role: 'user', content: 'Show retry helper', createdAt: 100 },
      {
        id: 'a1',
        role: 'assistant',
        model: 'gemma4:e4b',
        createdAt: 200,
        content: [
          'Here is the helper:',
          '```ts\nexport function retry() {}\n```',
          'And an empty block:',
          '```ts\n   \n```',
          'And a second block:',
          '```python\ndef sleep(): pass\n```',
        ].join('\n'),
      },
      { id: 'u2', role: 'user', content: 'Add tests', createdAt: 300 },
      {
        id: 'a2',
        role: 'assistant',
        model: 'gemma4:e4b',
        createdAt: 400,
        content: '```ts\ntest("retry", () => {});\n```\n```ts\nconst cutOff =',
      },
    ],
  };

  const all = extractSessionCodeBlocks(session);
  assert.equal(all.length, 3);
  assert.deepEqual(
    all.map((e) => [e.messageId, e.blockIndex, e.block.language, e.prompt]),
    [
      ['a1', 0, 'typescript', 'Show retry helper'],
      ['a1', 1, 'python', 'Show retry helper'],
      ['a2', 0, 'typescript', 'Add tests'],
    ]
  );

  const withoutStreaming = extractSessionCodeBlocks(session, { excludeMessageId: 'a2' });
  assert.equal(withoutStreaming.length, 2);
});

test('createSessionSnippetGroup nests all chat snippets under one parent node and stays idempotent', () => {
  let seq = 0;
  const makeId = () => `s-${++seq}`;
  const session: ChatSession = {
    id: 'chat-batch',
    projectId: 'proj-core',
    title: 'API Client Helpers',
    createdAt: 100,
    updatedAt: 400,
    messages: [
      { id: 'u1', role: 'user', content: 'Write fetch wrapper', createdAt: 100 },
      {
        id: 'a1',
        role: 'assistant',
        model: 'gemma4:e4b',
        createdAt: 200,
        content: '```ts\nexport const a = 1;\n```\n```ts\nexport const b = 2;\n```',
      },
      { id: 'u2', role: 'user', content: 'Add parser', createdAt: 300 },
      {
        id: 'a2',
        role: 'assistant',
        model: 'gemma4:e4b',
        createdAt: 400,
        content: '```ts\nexport const c = 3;\n```',
      },
    ],
  };

  // First save creates one parent group node and 3 child snippets beneath it.
  const first = createSessionSnippetGroup({
    session,
    existingSnippets: [],
    targetProjectId: 'proj-core',
    now: 1000,
    makeId,
  });
  assert.equal(first.rootCreated, true);
  assert.ok(first.root);
  assert.equal(first.root.title, 'API Client Helpers');
  assert.ok(first.root.tags.includes(CHAT_GROUP_TAG));
  assert.equal(first.created.length, 3);
  assert.equal(first.alreadySavedCount, 0);
  assert.ok(first.created.every((c) => c.parentId === first.root!.id));
  assert.ok(first.created.every((c) => c.sourceSessionId === 'chat-batch'));
  assert.equal(first.savedRefsByMessageId['a1'].length, 2);
  assert.equal(first.savedRefsByMessageId['a2'].length, 1);

  const afterFirst = [first.root, ...first.created];
  const tree = buildSnippetTree(afterFirst, afterFirst);
  assert.deepEqual(
    tree.map((n) => [n.snippet.id, n.depth, n.childCount]),
    [
      [first.root.id, 0, 3],
      [first.created[0].id, 1, 0],
      [first.created[1].id, 1, 0],
      [first.created[2].id, 1, 0],
    ]
  );

  // Re-running with the same chat skips all 3 already-saved snippets.
  const second = createSessionSnippetGroup({
    session,
    existingSnippets: afterFirst,
    targetProjectId: 'proj-core',
    now: 2000,
    makeId,
  });
  assert.equal(second.created.length, 0);
  assert.equal(second.alreadySavedCount, 3);
  assert.equal(second.root?.id, first.root.id);

  // Adding a new reply saves only the new snippet under the SAME parent node.
  const extendedSession: ChatSession = {
    ...session,
    messages: [
      ...session.messages,
      { id: 'u3', role: 'user', content: 'Add logger', createdAt: 500 },
      {
        id: 'a3',
        role: 'assistant',
        model: 'gemma4:e4b',
        createdAt: 600,
        content: '```ts\nexport const log = console.log;\n```',
      },
    ],
  };
  const third = createSessionSnippetGroup({
    session: extendedSession,
    existingSnippets: afterFirst,
    targetProjectId: 'proj-core',
    now: 3000,
    makeId,
  });
  assert.equal(third.rootCreated, false);
  assert.equal(third.root?.id, first.root.id);
  assert.equal(third.alreadySavedCount, 3);
  assert.equal(third.created.length, 1);
  assert.equal(third.created[0].parentId, first.root.id);
  assert.match(third.created[0].title, /^4\/4 · TYPESCRIPT ·/);

  // Deleting one saved child lets Save All recreate just that missing child.
  const missingOne = [first.root, first.created[0], first.created[2]];
  const stats = getSessionSnippetStats(session, missingOne);
  assert.equal(stats.total, 3);
  assert.equal(stats.alreadySaved, 2);
  assert.equal(stats.unsaved, 1);
  assert.equal(stats.unsavedEntries[0].blockIndex, 1);

  // A block already auto-saved via msg.savedSnippets is also recognised and not duplicated.
  const autoSavedChild = makeSnippet({
    id: 'auto-1',
    parentId: 'orig-parent',
    title: 'v2 Refactor · Orig',
    language: 'typescript',
    code: 'export const autoCode = 42;',
  });
  const autoSession: ChatSession = {
    id: 'chat-auto',
    projectId: 'proj-core',
    title: 'Auto Saved Chat',
    createdAt: 1,
    updatedAt: 2,
    messages: [
      { id: 'au1', role: 'user', content: 'Refactor', createdAt: 1 },
      {
        id: 'aa1',
        role: 'assistant',
        createdAt: 2,
        content: '```ts\nexport const autoCode = 42;\n```\n```ts\nexport const extra = 99;\n```',
        savedSnippets: [{ id: 'auto-1', title: autoSavedChild.title }],
      },
    ],
  };
  const autoRes = createSessionSnippetGroup({
    session: autoSession,
    existingSnippets: [autoSavedChild],
    targetProjectId: 'proj-core',
    now: 4000,
    makeId,
  });
  assert.equal(autoRes.alreadySavedCount, 1);
  assert.equal(autoRes.created.length, 1);
  assert.equal(autoRes.created[0].code, 'export const extra = 99;');
});

test('createSessionSnippetGroup supports single-block and per-message saves under one parent node', () => {
  let seq = 0;
  const makeId = () => `m-${++seq}`;
  const session: ChatSession = {
    id: 'chat-scoped',
    projectId: 'proj-core',
    title: 'Scoped PHP Courseware',
    createdAt: 100,
    updatedAt: 400,
    messages: [
      { id: 'u1', role: 'user', content: 'Part 1', createdAt: 100 },
      {
        id: 'a1',
        role: 'assistant',
        createdAt: 200,
        content: '```ts\nexport const one = 1;\n```\n```ts\nexport const two = 2;\n```',
      },
      { id: 'u2', role: 'user', content: 'Part 2', createdAt: 300 },
      {
        id: 'a2',
        role: 'assistant',
        createdAt: 400,
        content: '```ts\nexport const three = 3;\n```',
      },
    ],
  };

  // Save only block index 1 from a1 first: gets numbered 2/3 under a new root.
  const first = createSessionSnippetGroup({
    session,
    existingSnippets: [],
    targetProjectId: 'proj-core',
    onlyMessageId: 'a1',
    onlyBlockIndex: 1,
    now: 1000,
    makeId,
  });
  assert.equal(first.rootCreated, true);
  assert.equal(first.created.length, 1);
  assert.equal(first.created[0].parentId, first.root!.id);
  assert.match(first.created[0].title, /^2\/3 · TYPESCRIPT ·/);

  let store = [first.root!, ...first.created];
  const stats1 = getMessageSnippetStats(session, 'a1', store);
  assert.equal(stats1.total, 2);
  assert.equal(stats1.saved, 1);
  assert.equal(stats1.unsaved, 1);
  assert.equal(stats1.savedByIndex[0], undefined);
  assert.equal(stats1.savedByIndex[1]?.id, first.created[0].id);

  // Save remaining blocks in a1 only: reuses root and only creates block 0 (1/3).
  const second = createSessionSnippetGroup({
    session,
    existingSnippets: store,
    targetProjectId: 'proj-core',
    onlyMessageId: 'a1',
    now: 2000,
    makeId,
  });
  assert.equal(second.rootCreated, false);
  assert.equal(second.root?.id, first.root!.id);
  assert.equal(second.alreadySavedCount, 1);
  assert.equal(second.created.length, 1);
  assert.match(second.created[0].title, /^1\/3 · TYPESCRIPT ·/);

  store = [...store, ...second.created];
  const stats2 = getMessageSnippetStats(session, 'a1', store);
  assert.equal(stats2.total, 2);
  assert.equal(stats2.saved, 2);
  assert.equal(stats2.unsaved, 0);

  const a2Stats = getMessageSnippetStats(session, 'a2', store);
  assert.equal(a2Stats.total, 1);
  assert.equal(a2Stats.saved, 0);
  assert.equal(a2Stats.unsaved, 1);
});
