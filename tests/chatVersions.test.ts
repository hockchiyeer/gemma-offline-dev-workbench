import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  appendMessageVersion,
  getActiveVersionIndex,
  getMessageVersions,
  mergeSavedSnippetsOnActiveVersion,
  selectMessageVersion,
} from '../src/lib/chatVersions.ts';
import { createSessionSnippetGroup } from '../src/lib/snippetLineage.ts';
import type { ChatMessage, ChatSession } from '../src/types/vault.ts';

test('appendMessageVersion preserves v1, appends v2 and v3, and selectMessageVersion switches cleanly', () => {
  const base: ChatMessage = {
    id: 'a1',
    role: 'assistant',
    content: 'First answer',
    model: 'gemma4:e4b',
    createdAt: 100,
    durationMs: 1200,
  };

  const withV2 = appendMessageVersion(base, {
    content: 'Second answer',
    model: 'gemma4:e4b',
    createdAt: 200,
    durationMs: 900,
  });

  assert.equal(withV2.versions?.length, 2);
  assert.equal(withV2.activeVersionIndex, 1);
  assert.equal(withV2.content, 'Second answer');
  assert.equal(withV2.durationMs, 900);

  const withV3 = appendMessageVersion(withV2, {
    content: 'Third answer',
    model: 'gemma4:e4b',
    createdAt: 300,
    durationMs: 700,
  });

  assert.equal(getMessageVersions(withV3).length, 3);
  assert.equal(getActiveVersionIndex(withV3), 2);
  assert.equal(withV3.content, 'Third answer');

  const backToV1 = selectMessageVersion(withV3, 0);
  assert.equal(backToV1.activeVersionIndex, 0);
  assert.equal(backToV1.content, 'First answer');
  assert.equal(backToV1.durationMs, 1200);

  const clampedHigh = selectMessageVersion(withV3, 99);
  assert.equal(clampedHigh.activeVersionIndex, 2);
  assert.equal(clampedHigh.content, 'Third answer');

  const clampedLow = selectMessageVersion(withV3, -5);
  assert.equal(clampedLow.activeVersionIndex, 0);
  assert.equal(clampedLow.content, 'First answer');
});

test('appendMessageVersion replaces an empty placeholder instead of creating a blank v1', () => {
  const empty: ChatMessage = {
    id: 'a-empty',
    role: 'assistant',
    content: '   ',
    model: 'gemma4:e4b',
    createdAt: 100,
  };

  const filled = appendMessageVersion(empty, {
    content: 'Recovered reply',
    model: 'gemma4:e4b',
    createdAt: 200,
  });

  assert.equal(filled.versions, undefined);
  assert.equal(filled.activeVersionIndex, undefined);
  assert.equal(filled.content, 'Recovered reply');
});

test('mergeSavedSnippetsOnActiveVersion isolates savedSnippets per version', () => {
  const v1: ChatMessage = {
    id: 'a1',
    role: 'assistant',
    content: '```ts\nexport const v = 1;\n```',
    model: 'gemma4:e4b',
    createdAt: 100,
  };
  const v2 = appendMessageVersion(v1, {
    content: '```ts\nexport const v = 2;\n```',
    model: 'gemma4:e4b',
    createdAt: 200,
  });

  const v2Saved = mergeSavedSnippetsOnActiveVersion(v2, [{ id: 's-v2', title: 'v2 snippet' }]);
  assert.deepEqual(v2Saved.savedSnippets, [{ id: 's-v2', title: 'v2 snippet' }]);
  assert.equal(v2Saved.versions?.[0].savedSnippets, undefined);
  assert.deepEqual(v2Saved.versions?.[1].savedSnippets, [{ id: 's-v2', title: 'v2 snippet' }]);

  const viewingV1 = selectMessageVersion(v2Saved, 0);
  assert.equal(viewingV1.savedSnippets, undefined);
  const v1Saved = mergeSavedSnippetsOnActiveVersion(viewingV1, [{ id: 's-v1', title: 'v1 snippet' }]);
  assert.deepEqual(v1Saved.versions?.[0].savedSnippets, [{ id: 's-v1', title: 'v1 snippet' }]);
  assert.deepEqual(v1Saved.versions?.[1].savedSnippets, [{ id: 's-v2', title: 'v2 snippet' }]);
});

test('createSessionSnippetGroup saves v2 code blocks separately from v1 blocks on the same message', () => {
  let seq = 0;
  const makeId = () => `sv-${++seq}`;
  const v1Msg: ChatMessage = {
    id: 'a1',
    role: 'assistant',
    model: 'gemma4:e4b',
    createdAt: 100,
    content: '```ts\nexport const impl = () => 1;\n```',
  };
  const withV2 = appendMessageVersion(v1Msg, {
    model: 'gemma4:e4b',
    createdAt: 200,
    content: '```ts\nexport const impl = () => 2;\n```',
  });

  const sessionV1: ChatSession = {
    id: 'chat-ver',
    projectId: 'p',
    title: 'Versioned Chat',
    createdAt: 1,
    updatedAt: 2,
    messages: [
      { id: 'u1', role: 'user', content: 'Write impl', createdAt: 50 },
      selectMessageVersion(withV2, 0),
    ],
  };

  const first = createSessionSnippetGroup({
    session: sessionV1,
    existingSnippets: [],
    targetProjectId: 'p',
    makeId,
  });
  assert.equal(first.created.length, 1);
  assert.equal(first.created[0].sourceVersion, 1);
  assert.match(first.created[0].title, /\(v1\)/);

  const sessionV2: ChatSession = {
    ...sessionV1,
    messages: [sessionV1.messages[0], withV2],
  };
  const second = createSessionSnippetGroup({
    session: sessionV2,
    existingSnippets: [first.root!, ...first.created],
    targetProjectId: 'p',
    makeId,
  });
  assert.equal(second.rootCreated, false);
  assert.equal(second.root?.id, first.root?.id);
  assert.equal(second.created.length, 1);
  assert.equal(second.created[0].sourceVersion, 2);
  assert.match(second.created[0].title, /\(v2\)/);
  assert.equal(second.created[0].code, 'export const impl = () => 2;');
});
