/**
 * TypeScript reader decisions end to end: which catch or .catch drops an
 * error around I/O (dropped-error), which assertion runs on only some paths
 * of a test (conditional-assertion), which mock replaces the module a test is
 * named after (mocked-subject), and which component forms count as memoized
 * (performance). They replace the droppedErrors, conditionalAssertions,
 * mockedSubjects and memoDetection unit specs.
 */
import type { CaseSample, CaseSamples } from './types.js';

/** The subject module the mocked-subject cases test. */
const PRICE = 'export const total = (n: number): number => n * 2;\n';
/** What the memo-child finding says about its child. */
const WRAPPED = "'Row' is wrapped in memo";

let n = 0;
/** A TypeScript file in a directory of its own. */
/** A typed D1 handle the dynamic-sql cases query through. */
const D1 = 'declare const getDb: () => D1Database;\nconst db: D1Database = getDb();\n';

const ts = (name: string, code: string, more: Partial<CaseSample> = {}): CaseSample => ({ name, path: `tr${n++}/m.ts`, code, ...more });
/** A test file `file` in a directory of its own, beside its subject. */
const spec = (name: string, file: string, code: string, more: Partial<CaseSample> = {}): CaseSample =>
  ({ name, path: `tr${n++}/${file}`, code, ...more });
/** A test body run inside `it`. */
const it = (body: string): string => `it('charges', async () => {\n${body}\n});\n`;

/** A component body branching enough to want memoization. */
const STATUS_BODY = `({ code }: { code: number }) {
  if (code === 200) return <b>ok</b>;
  if (code === 301) return <b>moved</b>;
  if (code === 404) return <b>missing</b>;
  if (code === 429) return <b>slow down</b>;
  if (code === 500) return <b>error</b>;
  return code > 500 ? <b>down</b> : <b>other</b>;
}`;
/** The same body as an arrow function. */
const STATUS_ARROW = `({ code }: { code: number }) => {
  if (code === 200) return <b>ok</b>;
  if (code === 301) return <b>moved</b>;
  if (code === 404) return <b>missing</b>;
  if (code === 429) return <b>slow down</b>;
  if (code === 500) return <b>error</b>;
  return code > 500 ? <b>down</b> : <b>other</b>;
}`;
/** A file declaring Row as `rowExpr` and a List passing it an inline onSelect. */
const ROW = (rowExpr: string): string =>
  `export const Row = ${rowExpr};\n\nexport function List({ ids }: { ids: string[] }) {\n  return <ul>{ids.map((id) => <Row key={id} onSelect={() => console.info(id)} />)}</ul>;\n}\n`;

/** A memo-wrapped Row in a/Row.tsx, beside the file under test. */
const MEMO_ROW = { 'a/Row.tsx': "import { memo } from 'react';\nexport const Row = memo(function Row({ onSelect }: { onSelect: () => void }) {\n  return <div onClick={onSelect}>row</div>;\n});\n" };
/** A plain Row in a/Row.tsx, and a memo Row in z/Row.tsx elsewhere in the project. */
const PLAIN_ROW_MEMO_ELSEWHERE = {
  'a/Row.tsx': 'export function Row({ onSelect }: { onSelect: () => void }) {\n  return <div onClick={onSelect}>row</div>;\n}\n',
  'z/Row.tsx': MEMO_ROW['a/Row.tsx'],
};
/** A component rendering Row with an inline onSelect. */
const RENDERS_ROW = "export function Grid({ ids }: { ids: string[] }) {\n  return <ul>{ids.map((id) => <Row key={id} onSelect={() => console.info(id)} />)}</ul>;\n}\n";

/** A TSX component file in a directory of its own. */
const tsx = (name: string, code: string, more: Partial<CaseSample> = {}): CaseSample => ({ name, path: `tr${n++}/Status.tsx`, code, ...more });

/** TypeScript reader cases by rule ID. */
export const TS_READER_CASES: CaseSamples = {
  'dynamic-sql-construction': {
    invalid: [
      ts('SQL concatenated in query() names the function and says concatenation',
        `${D1}export async function search(id: string) {\n  return db.query("SELECT * FROM t WHERE id = " + id);\n}\n`,
        { count: 1, mentions: ['concatenation', 'search'] }),
      ts('SQL interpolated in a template literal says interpolation',
        `${D1}export async function search(id: string) {\n  return db.query(\`SELECT * FROM t WHERE id = \${id}\`);\n}\n`,
        { count: 1, mentions: ['interpolation'] }),
      ts('a query() call inside a template substitution is still code',
        `${D1}export async function label(id: string) {\n  return \`\${await db.query("SELECT * FROM t WHERE id = " + id)}\`;\n}\n`,
        { count: 1 }),
      ts('two dynamic queries in one function are two findings',
        `${D1}export async function both(id: string, name: string) {\n  await db.query("SELECT * FROM t WHERE id = " + id);\n  return db.query("SELECT * FROM t WHERE name = " + name);\n}\n`,
        { count: 2 }),
    ],
    valid: [
      ts('query() written in a comment or a string literal is text, not a call',
        `${D1}// db.query("SELECT * FROM t WHERE id = " + id) is what not to write.\nexport const SAMPLES = [\n  { code: 'db.query("SELECT * FROM users WHERE id = " + userId)' },\n  { code: \`db.execute("DELETE FROM t WHERE id = " + id)\` },\n];\n`),
    ],
  },
  'dropped-error': {
    invalid: [
      ts('a default returned over awaited I/O, with or without a binding',
        'declare const db: { query(s: string): Promise<unknown[]> };\ndeclare function fetchUser(id: string): Promise<unknown>;\n'
        + 'export async function rows(sql: string): Promise<unknown[]> {\n  try { return await db.query(sql) } catch { return [] }\n}\n'
        + 'export async function user(id: string): Promise<unknown> {\n  try {\n    return await fetchUser(id);\n  } catch (err) {\n    return null;\n  }\n}\n',
        { count: 2 }),
      ts('a default a returned .then turns into success, and a local wrapper exported through an object shorthand',
        "import { writeFile, readFile } from 'node:fs/promises';\n"
        + 'export function save(p: string, s: string): Promise<boolean> { return writeFile(p, s).catch(() => null).then(() => true); }\n'
        + "const load = (p: string) => readFile(p, 'utf8').catch(() => '');\nexport const api = { load };\nexport async function warm() { await load('x'); }\n",
        { count: 2 }),
      ts('a local wrapper exported through an object bound first and exported by name',
        "import { readFile } from 'node:fs/promises';\n"
        + "const load = (p: string) => readFile(p, 'utf8').catch(() => '');\nexport async function warm() { await load('x'); }\nconst api = { load, warm };\nexport default api;\n"),
      ts('a generator expression bounds its body: its own dropped I/O error counts, not the try around its definition',
        'declare const db: { query(s: string): Promise<unknown[]> };\n'
        + 'export function stream(sql: string): () => AsyncGenerator<never, unknown[]> {\n  try {\n    const rows = async function* () {\n'
        + '      try { return await db.query(sql) } catch { return [] }\n    };\n    return rows;\n  } catch {\n    return null;\n  }\n}\n',
        { count: 1, mentions: ['[]'] }),
      ts('an fs, child_process or fetch call without await',
        "import { readFileSync } from 'node:fs';\nconst cp = require('child_process');\n"
        + "export function cfg(): string { try { return readFileSync('c', 'utf8') } catch { return '' } }\n"
        + "export function sh(): string { try { return cp.execSync('ls').toString() } catch { return '' } }\n"
        + "export function go(): unknown { try { return fetch('/x') } catch { return {} } }\n",
        { count: 3 }),
      ts('a promise .catch or rejection handler that ignores the error and yields a default',
        'declare function load(): Promise<{ rows: unknown[] }>;\ndeclare const api: { get(u: string): Promise<unknown> };\ndeclare const u: string;\n'
        + 'export const a = () => load().catch(() => []);\n'
        + 'export const b = () => fetch(u).then((r) => r.json()).catch((err) => null);\n'
        + 'export const c = () => api.get(u).catch(function () { return {}; });\n'
        + 'export const d = () => load().then((r) => r.rows, () => []);\n',
        { count: 4 }),
      ts('undefined is a default when the result is read',
        'declare function lookup(id: string): Promise<{ title: string }>;\ndeclare function link(): Promise<unknown>;\ndeclare function other(): Promise<unknown>;\ndeclare function load(): Promise<unknown>;\ndeclare const id: string;\n'
        + 'export async function a() { const bound = await lookup(id).catch(() => undefined); return bound?.title; }\n'
        + 'export async function b() { return Promise.all([link().catch(() => undefined), other()]); }\n'
        + 'export async function c() { const old = load().catch(() => undefined); await old; return old; }\n',
        { count: 3 }),
      ts('a default read through a function that returns it, or through a race whose callback takes the value',
        'declare function notify(): Promise<unknown>;\ndeclare function clear(): Promise<unknown>;\ndeclare function use(v: unknown): void;\ndeclare const timeout: Promise<void>;\n'
        + 'const send = () => notify().catch(() => undefined);\n'
        + 'export async function a() { const sent = await send(); return sent; }\n'
        + 'export function b() { const cleared = clear().catch(() => null); void Promise.race([cleared, timeout]).then((v) => use(v)); }\n',
        { count: 2 }),
      ts('an exported function returning the default: callers in other files read it',
        'export const loadUsers = () => fetch(\'/u\').then((r) => r.json()).catch(() => []);\n'
        + 'export async function warm() { await loadUsers(); }\n',
        { count: 1, mentions: ['[]'] }),
      ts('a default-exported function returning the default: its importers read it',
        'const loadUsers = () => fetch(\'/u\').then((r) => r.json()).catch(() => []);\n'
        + 'export async function warm() { await loadUsers(); }\nexport default loadUsers;\n',
        { count: 1, mentions: ['[]'] }),
      ts('a .catch default handed to any other call is still read',
        'declare function schedule(p: Promise<unknown>): void;\ndeclare function bump(id: string): Promise<unknown>;\n'
        + 'export function a(id: string): void { schedule(bump(id).catch(() => [])); }\n',
        { count: 1, mentions: ['[]'] }),
    ],
    valid: [
      ts('a pure parse fallback, a used or rethrown error, or a non-default return',
        'declare function q(): Promise<unknown>;\ndeclare function log(e: unknown): void;\ndeclare const cached: unknown;\ndeclare function run(f: () => Promise<unknown>): unknown;\n'
        + 'export function p(s: string): unknown { try { return JSON.parse(s) } catch { return null } }\n'
        + 'export async function a(): Promise<unknown> { try { return await q() } catch (e) { log(e); return [] } }\n'
        + 'export async function b(): Promise<unknown> { try { return await q() } catch (e) { throw e } }\n'
        + 'export async function c(): Promise<unknown> { try { return await q() } catch { return cached } }\n'
        + 'export async function d(): Promise<unknown> { try { return await q() } catch { return [1] } }\n'
        + 'export async function e(): Promise<boolean> { try { await q(); return true } catch { return false } }\n'
        + "export async function m(): Promise<string> { try { return await q() } catch { return 'Invite the bot first, then retry.' } }\n"
        + 'export async function f(): Promise<unknown> { try { return run(async () => await q()) } catch { return [] } }\n'),
      ts('a default whose promise is only raced before a callback that takes no value, or returned by a function whose every call is a discarded await',
        'declare function clear(): Promise<unknown>;\ndeclare function leave(): void;\ndeclare const timeout: Promise<void>;\ndeclare const url: string;\n'
        + 'export function signOut() { const cleared = clear().catch(() => undefined); void Promise.race([cleared, timeout]).then(() => leave()); }\n'
        + 'export function flushAll() { void clear().catch(() => null).then(() => leave()).finally(() => leave()); }\n'
        + "const report = (step: string) => fetch(url, { method: 'POST', body: step }).catch(() => undefined);\n"
        + "export async function walk() { await report('one'); await report('two'); }\n"),
      ts('a .catch that uses the error, yields a non-default, falls back from a body parse, or whose result is discarded',
        'declare function load(): Promise<unknown>;\ndeclare function fallback(e: unknown): unknown;\ndeclare function log(e: unknown): void;\ndeclare const cached: unknown;\n'
        + 'declare function handle(e: unknown): unknown;\ndeclare const db: { delete(t: unknown): Promise<unknown> };\ndeclare const t: unknown;\ndeclare function notify(u: unknown): Promise<unknown>;\n'
        + 'declare const u: unknown;\ndeclare function track(e: unknown): Promise<unknown>;\ndeclare const e: unknown;\ndeclare function sync(): Promise<unknown>;\ndeclare function go(): void;\n'
        + 'declare const res: Response;\ndeclare function ok(): void;\ndeclare function report(e: unknown): void;\n'
        + 'export const a = () => load().catch((e) => fallback(e));\n'
        + 'export const b = () => load().catch((e) => { log(e); return []; });\n'
        + 'export const c = () => load().catch(() => cached);\n'
        + 'export const d = () => load().catch(() => false);\n'
        + 'export const f = () => load().catch(() => {});\n'
        + 'export const g = () => load().catch(handle);\n'
        + 'export async function h() { await db.delete(t).catch(() => undefined); }\n'
        + 'export async function h2() { await notify(u).catch(() => null); }\n'
        + 'export function h3() { void track(e).catch(() => []); }\n'
        + 'export function h4() { (sync().catch(() => undefined)); }\n'
        + 'export async function h5() { const old = load().catch(() => undefined); go(); await old; }\n'
        + 'export const i = () => res.json().catch(() => ({}));\n'
        + 'export const j = () => res.text().catch(() => null);\n'
        + 'export const k = () => load().then(() => []);\n'
        + 'export const l = () => load().then(ok, (e) => report(e));\n'),
      ts('a .catch default handed to waitUntil, which runs it past the response and ignores its value',
        'declare const ctx: { waitUntil(p: Promise<unknown>): void };\ndeclare function waitUntil(p: Promise<unknown>): void;\ndeclare function bump(id: string): Promise<unknown>;\n'
        + 'export function a(id: string): void { ctx.waitUntil(bump(id).catch(() => undefined)); }\n'
        + 'export function b(id: string): void { waitUntil(bump(id).catch(() => [])); }\n'),
    ],
  },
  'conditional-assertion': {
    invalid: [
      spec('an expect in a catch, under an if, in a ternary, after && and in a .catch callback', 'a.test.ts', it([
        "  try { await charge() } catch (e) { expect(e.code).toBe('DECLINED') }",
        '  const res = await get();',
        '  if (res.ok) expect(res.body).toEqual(order)',
        '  res.ok ? expect(res.status).toBe(200) : null;',
        '  res.ok && assert.equal(res.status, 200);',
        '  await charge().catch((e) => expect(e).toBeDefined());',
      ].join('\n')), { count: 5 }),
    ],
    valid: [
      spec('rejects, finally, loops, helpers, both branches asserting, a catch after a forced failure, and assertions outside a test', 'a.test.ts', [
        "test('charges', async () => {",
        "  await expect(charge()).rejects.toThrow('DECLINED')",
        '  try { await charge() } finally { expect(spy).toHaveBeenCalled() }',
        '  for (const r of rows) expect(r.id).toBeDefined();',
        '  const check = (r) => { if (r) expect(r).toBeTruthy() };',
        '  expect(total).toBe(3);',
        "  if (res.status === 200) { expect(body.ok).toBe(true) } else { expect(res.status).toBeGreaterThanOrEqual(400) }",
        "  try { await charge(); throw new Error('should have thrown') } catch (e) { expect(e.code).toBe('DECLINED') }",
        "  try { await charge(); expect.fail('should reject') } catch (e) { expect(e.code).toBe('DECLINED') }",
        "  expect(ctx.actor.type).toBe('mcp');",
        "  if (ctx.actor.type === 'mcp') { expect(ctx.actor.keyId).toBe('k1') }",
        '});',
        'function helper(x) { if (x) expect(x).toBe(1) }',
      ].join('\n')),
    ],
  },
  'mocked-subject': {
    invalid: [
      spec('the subject automocked, or replaced by a factory, by any spelling of its path', 'price.test.ts', [
        "import { total } from './price';",
        "vi.mock('./price')",
        "jest.mock('./price.ts', () => ({ total: () => 0 }))",
        "it('totals', () => { expect(total(2)).toBe(4) });",
      ].join('\n'), { files: { 'price.ts': PRICE }, count: 2 }),
      spec('a test under __tests__ names the module above it', '__tests__/price.ts', "vi.mock('../price/index')\nit('totals', () => {});\n",
        { files: { 'price/index.ts': PRICE }, count: 1 }),
    ],
    valid: [
      spec('a partial mock, a spy mock, another module, or a package', 'price.test.ts', [
        "vi.mock('./price', async (importActual) => ({ ...(await importActual()), now: () => 0 }))",
        "vi.mock('./price', async (orig) => ({ ...(await orig()), now: () => 0 }))",
        "jest.mock('./price', () => ({ ...jest.requireActual('./price'), now: () => 0 }))",
        "vi.mock('./price', { spy: true })",
        "vi.mock('./tax')",
        "vi.mock('price')",
        "it('totals', () => {});",
      ].join('\n'), { files: { 'price.ts': PRICE, 'tax.ts': 'export const rate = 0.2;\n' } }),
      spec('a file that is not a test names no subject', 'price.ts', "vi.mock('./price')\nexport const total = 1;\n"),
    ],
  },
  'performance': {
    valid: [
      tsx('React.memo around an arrow is memoized', `import React from 'react';\nexport const Status = React.memo(${STATUS_ARROW});\n`),
      tsx('a plain function exported as memo(Status) is memoized', `import { memo } from 'react';\nfunction Status${STATUS_BODY}\nexport default memo(Status);\n`),
      { name: 'a file\'s own plain Row is not the memo Row another file declares', path: 'b/List.tsx', ownProject: true, files: MEMO_ROW,
        code: `function Row({ onSelect }: { onSelect: () => void }) {\n  return <div onClick={onSelect}>row</div>;\n}\n${RENDERS_ROW}` },
      { name: 'an ESM ./Row.js import names the plain a/Row.tsx, not a memo Row elsewhere', path: 'a/Grid.tsx', ownProject: true, files: PLAIN_ROW_MEMO_ELSEWHERE,
        code: `import { Row } from './Row.js';\n${RENDERS_ROW}` },
      tsx('an inline handler passed to a plain component is not reported', ROW('function Row({ onSelect }: { onSelect: () => void }) {\n  return <div onClick={onSelect}>row</div>;\n}').replace('export const Row = function Row', 'export function Row')),
    ],
    invalid: [
      tsx('a plain function component wants memoization', `export function Status${STATUS_BODY}\n`, { count: 1, mentions: ['Status'] }),
      tsx('an inline handler passed to memo(function Row …) defeats the memo', `import { memo } from 'react';\n${ROW('memo(function Row({ onSelect }: { onSelect: () => void }) {\n  return <div onClick={onSelect}>row</div>;\n})')}`,
        { count: 1, mentions: [WRAPPED] }),
      { name: 'a memo Row imported from another file is the memo one', path: 'c/Grid.tsx', ownProject: true, files: MEMO_ROW,
        code: `import { Row } from '../a/Row';\n${RENDERS_ROW}`, count: 1, mentions: [WRAPPED] },
      { name: 'a default import of a module exporting memo(Row) as default is the memo Row', path: 'c/Grid.tsx', ownProject: true,
        files: { 'a/Row.tsx': "import { memo } from 'react';\nfunction Row({ onSelect }: { onSelect: () => void }) {\n  return <div onClick={onSelect}>row</div>;\n}\nexport default memo(Row);\n" },
        code: `import Row from '../a/Row';\n${RENDERS_ROW}`, count: 1, mentions: [WRAPPED] },
      { name: 'a memo Row imported under another name is the memo one', path: 'c/Grid.tsx', ownProject: true, files: MEMO_ROW,
        code: `import { Row as Line } from '../a/Row';\n${RENDERS_ROW.replace('<Row ', '<Line ')}`, count: 1, mentions: ['wrapped in memo'] },
      { name: 'a memo Row imported with an ESM ./Row.js specifier is the memo Row.tsx', path: 'a/Grid.tsx', ownProject: true, files: MEMO_ROW,
        code: `import { Row } from './Row.js';\n${RENDERS_ROW}`, count: 1, mentions: [WRAPPED] },
      tsx('an inline handler passed to React.memo(arrow) defeats the memo', `import React from 'react';\n${ROW('React.memo(({ onSelect }: { onSelect: () => void }) => <div onClick={onSelect}>row</div>)')}`,
        { count: 1, mentions: [WRAPPED] }),
    ],
  },
};
