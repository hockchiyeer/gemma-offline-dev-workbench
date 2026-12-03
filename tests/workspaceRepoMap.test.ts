import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractSymbols, rankFiles, renderRepoMap, type FileEntry } from '../src/lib/workspaceCore.ts';
import { estimateTokens, SAFETY_MARGIN } from '../src/lib/tokenEstimate.ts';
import { gatherWorkspaceContext } from '../src/lib/workspaceContext.ts';
import type { WorkspaceConnection } from '../src/lib/workspaceClient.ts';
import type { SymbolHit } from '../src/types/workspace.ts';

const sym = (path: string, name: string, line = 1, extra: Partial<SymbolHit> = {}): SymbolHit => ({
  name,
  kind: 'function',
  path,
  line,
  signature: `export function ${name}(): void`,
  ...extra,
});

function entry(path: string, names: string[], over: Partial<FileEntry> = {}): FileEntry {
  return {
    path,
    size: 100,
    mtimeMs: 1000,
    language: path.endsWith('.py') ? 'python' : 'typescript',
    indexed: true,
    lineCount: 40,
    imports: [],
    symbols: names.map((n, i) => sym(path, n, i * 5 + 1)),
    ...over,
  };
}
const toMap = (entries: FileEntry[]) => new Map(entries.map((e) => [e.path, e]));
const cost = (text: string) => Math.ceil(estimateTokens(text) * SAFETY_MARGIN);

// ---------------------------------------------------------------------------------------------
// 1. The budget is in tokens, so non-Latin text cannot overflow it
// ---------------------------------------------------------------------------------------------

test('map budget: Chinese-named code stays inside the token budget (a 3.2 chars/token guess overflowed by ~70%)', () => {
  const files = toMap(
    Array.from({ length: 40 }, (_, i) => {
      const e = entry(`src/模块/用户管理/文件${i}.ts`, ['获取用户信息', '更新用户资料', '删除用户账号', '查询订单列表'].map((n) => `${n}${i}`));
      return {
        ...e,
        symbols: e.symbols.map((s) => ({ ...s, signature: `export async function ${s.name}(用户标识: string, 选项: 查询选项): Promise<用户资料>` })),
      };
    })
  );
  for (const budget of [150, 400, 900]) {
    const map = renderRepoMap(files, budget, []);
    assert.ok(cost(map.text) <= budget, `budget ${budget}: map costs ${cost(map.text)} tokens`);
    assert.ok(map.files >= 1, 'something is always shown');
  }
});

test('map budget: ordinary code stays inside the budget at every size, and larger budgets show more', () => {
  const files = toMap(Array.from({ length: 80 }, (_, i) => entry(`src/area${i % 7}/module${i}.ts`, ['alpha', 'beta', 'gamma'].map((n) => `${n}${i}`))));
  let previous = 0;
  for (const budget of [100, 300, 600, 1200, 3000]) {
    const map = renderRepoMap(files, budget, []);
    assert.ok(cost(map.text) <= budget, `budget ${budget}: ${cost(map.text)}`);
    assert.ok(map.files >= previous, 'a bigger budget never shows fewer files');
    previous = map.files;
  }
});

// ---------------------------------------------------------------------------------------------
// 2. The question steers the ranking
// ---------------------------------------------------------------------------------------------

test('ranking: words of the question that appear in a path or symbol name outrank plain centrality, but not the focus file', () => {
  const hub = entry('src/lib/hub.ts', ['hubThing']);
  const importers = Array.from({ length: 2 }, (_, i) => entry(`src/use${i}.ts`, [`use${i}`], { imports: ['./lib/hub'] }));
  const login = entry('src/auth/login.ts', ['signIn', 'checkPassword']);
  const billing = entry('src/billing/invoice.ts', ['calculateTotal']);
  const files = toMap([hub, ...importers, login, billing]);

  const plain = rankFiles(files, []).map((f) => f.path);
  assert.equal(plain[0], 'src/lib/hub.ts', 'with no question, the most-imported file leads');

  const asked = rankFiles(files, [], 'how does sign in check the password').map((f) => f.path);
  assert.equal(asked[0], 'src/auth/login.ts', 'the question outranks centrality');
  assert.ok(asked.indexOf('src/billing/invoice.ts') > asked.indexOf('src/auth/login.ts'));

  const pointed = rankFiles(files, ['src/billing/invoice.ts'], 'how does sign in check the password').map((f) => f.path);
  assert.equal(pointed[0], 'src/billing/invoice.ts', 'a file the user pointed at still wins');
  assert.equal(pointed[1], 'src/auth/login.ts');

  assert.deepEqual(rankFiles(files, [], '').map((f) => f.path), plain, 'an empty question changes nothing');
  assert.deepEqual(rankFiles(files, [], 'zzz qqq').map((f) => f.path), plain, 'a question that matches nothing changes nothing');
});

test('ranking: the question reaches the ranker through renderRepoMap, and through gather', async () => {
  const files = toMap([
    entry('src/a.ts', ['unrelatedA'], { mtimeMs: 5000 }),
    entry('src/b.ts', ['unrelatedB'], { mtimeMs: 4000 }),
    entry('src/payments/retry.ts', ['retryFailedPayment'], { mtimeMs: 1 }),
  ]);
  const first = (text: string) => text.split('\n')[0];
  assert.equal(first(renderRepoMap(files, 200, []).text), 'src/a.ts');
  assert.equal(first(renderRepoMap(files, 200, [], 'retry failed payment').text), 'src/payments/retry.ts');

  const calls: unknown[][] = [];
  const conn = {
    repoMap: async (...args: unknown[]) => {
      calls.push(args);
      return { text: 'src/x.ts', files: 1, symbols: 1 };
    },
  } as unknown as WorkspaceConnection;
  await gatherWorkspaceContext({
    conn,
    workspace: { path: '/tmp/proj', autoRetrieve: false, repoMap: true },
    question: 'how are failed payments retried',
    refs: [],
    retrieveK: 3,
    mapTokens: 300,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 300);
  assert.equal(calls[0][3], 'how are failed payments retried', 'the question is passed so the outline can be biased to it');
});

// ---------------------------------------------------------------------------------------------
// 3. Tiered layout
// ---------------------------------------------------------------------------------------------

test('tiered layout: a few top files in detail, then many more by path, within the budget', () => {
  const files = toMap(Array.from({ length: 120 }, (_, i) => entry(`src/pkg${i % 9}/file${i}.ts`, ['one', 'two', 'three', 'four'].map((n) => `${n}File${i}`), { mtimeMs: i })));
  const map = renderRepoMap(files, 400, []);
  const lines = map.text.split('\n');
  const alsoLine = lines.find((l) => l.startsWith('Also: '));
  assert.ok(alsoLine, 'a path list follows the detailed files');
  const listed = alsoLine!.slice('Also: '.length).split(', ');
  const detailed = lines.filter((l) => /^[\w./-]+\.ts$/.test(l));
  assert.ok(detailed.length >= 1 && detailed.length <= 4, `detailed files: ${detailed.length}`);
  assert.ok(listed.length >= 10, `only ${listed.length} extra paths listed at 400 tokens`);
  assert.equal(map.files, detailed.length + listed.length);
  assert.ok(cost(map.text) <= 400);
  assert.equal(new Set([...detailed, ...listed]).size, detailed.length + listed.length, 'no file appears twice');
  const m = map.text.match(/… plus (\d+) more source files not shown/);
  assert.ok(m, 'the footer says how much is left out');
  assert.equal(Number(m![1]) + map.files, 120, 'shown + omitted accounts for every file');
  assert.ok(detailed[0].startsWith('src/'), 'detail comes first');
  assert.ok(map.text.indexOf(detailed[0]) < map.text.indexOf('Also: '));
});

test('tiered layout: when everything fits there is no footer, and a tiny budget still shows the top file', () => {
  const few = toMap([entry('src/a.ts', ['one']), entry('src/b.ts', ['two'])]);
  const all = renderRepoMap(few, 1000, []);
  assert.ok(!all.text.includes('more source files'));
  assert.equal(all.files, 2);

  const big = toMap([entry('src/huge.ts', Array.from({ length: 12 }, (_, i) => `veryLongFunctionNameNumber${i}`)), entry('src/tiny.ts', ['t'])]);
  const small = renderRepoMap(big, 100, []);
  assert.ok(small.files >= 1);
  assert.ok(cost(small.text) <= 100);
  assert.ok(small.text.includes('src/'), 'at least a path is shown even when the top file is too big for detail');

  assert.equal(renderRepoMap(new Map(), 400, []).text, '');
});

// ---------------------------------------------------------------------------------------------
// 4. Nested symbols
// ---------------------------------------------------------------------------------------------

test('nested JS/TS declarations are flagged, kept for search, and left out of the map', () => {
  const code = [
    'export function Page() {',
    '  const handleSave = async () => {',
    '    await save();',
    '  };',
    '  function helper() {}',
    '  return null;',
    '}',
    '',
    'export const API_URL = "x";',
    'export interface Props { a: string }',
    '',
  ].join('\n');
  const symbols = extractSymbols('src/Page.tsx', 'typescript', code);
  const byName = Object.fromEntries(symbols.map((s) => [s.name, s]));
  assert.equal(byName.Page.nested, undefined);
  assert.equal(byName.API_URL.nested, undefined);
  assert.equal(byName.Props.nested, undefined);
  assert.equal(byName.handleSave.nested, true);
  assert.equal(byName.helper.nested, true);

  const files = toMap([entry('src/Page.tsx', [], { symbols })]);
  const text = renderRepoMap(files, 400, []).text;
  assert.ok(text.includes('function Page') && text.includes('API_URL') && text.includes('interface Props'));
  assert.ok(!text.includes('handleSave') && !text.includes('helper'), `nested declarations should not clutter the outline:\n${text}`);

  // A file whose only symbols are nested still appears with them, rather than as an empty entry.
  const onlyNested = toMap([entry('src/x.ts', [], { symbols: [sym('src/x.ts', 'inner', 3, { nested: true })] })]);
  assert.ok(renderRepoMap(onlyNested, 400, []).text.includes('inner'));

  // Python/Go/etc. indentation means a class member, not a closure: no flag.
  const py = extractSymbols('a.py', 'python', 'class A:\n    def method(self):\n        pass\n');
  assert.ok(py.every((s) => s.nested === undefined));
});

// ---------------------------------------------------------------------------------------------
// 5. Python imports
// ---------------------------------------------------------------------------------------------

test('python imports: relative, parent-relative, absolute, package and src-layout imports all count toward centrality', () => {
  const py = (path: string, imports: string[]) => entry(path, [path.split('/').pop()!.replace('.py', '')], { imports, mtimeMs: 1 });
  const files = toMap([
    py('app/main.py', ['.models', '..core', '.', 'pkg.util', 'helpers', 'src_pkg.tools', 'os', 'numpy']),
    py('app/models.py', []),
    py('app/__init__.py', []),
    py('core.py', []),
    py('pkg/util.py', []),
    py('app/helpers.py', []),
    py('src/src_pkg/tools.py', []),
    py('app/zzz_unused.py', []),
  ]);
  const order = rankFiles(files, []).map((f) => f.path);
  const unused = order.indexOf('app/zzz_unused.py');
  for (const imported of ['app/models.py', 'app/__init__.py', 'core.py', 'pkg/util.py', 'app/helpers.py', 'src/src_pkg/tools.py']) {
    assert.ok(order.indexOf(imported) < unused, `${imported} should rank above an unimported file: ${order.join(' > ')}`);
  }
});

test('python imports: stdlib and third-party names, bare ambiguous names and self-imports create no edges', () => {
  const py = (path: string, imports: string[]) => entry(path, ['x'], { imports, mtimeMs: 1 });
  const files = toMap([py('a/main.py', ['os', 'json', 'requests', 'util', 'a.main']), py('b/util.py', []), py('c/json_helpers.py', [])]);
  const inboundOrder = rankFiles(files, []).map((f) => f.path);
  // nothing is imported by anyone: pure tie-break order (alphabetical), not "b/util.py first"
  assert.deepEqual(inboundOrder, ['a/main.py', 'b/util.py', 'c/json_helpers.py']);
});

test('typescript import resolution is unchanged', () => {
  const ts = (path: string, imports: string[]) => entry(path, ['x'], { imports, mtimeMs: 1 });
  const files = toMap([ts('src/a.ts', ['./b', './c.js', './dir']), ts('src/b.ts', []), ts('src/c.ts', []), ts('src/dir/index.ts', []), ts('src/zzz.ts', [])]);
  const order = rankFiles(files, []).map((f) => f.path);
  const zzz = order.indexOf('src/zzz.ts');
  for (const p of ['src/b.ts', 'src/c.ts', 'src/dir/index.ts']) assert.ok(order.indexOf(p) < zzz, p);
});
