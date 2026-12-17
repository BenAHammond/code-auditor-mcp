/** loop-query follows a TypeScript loop's call to the query the called function runs. */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runLoopQueriesSlice } from '../phase/runner.js';

const IMPORT_PG = "import { Pool } from 'pg';";
const EACH = 'export async function each(ids: number[]) {';
const NAME_FN = 'async function name(id: number) {';
const RETURN_NAME = '  return r.rows[0].name;';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const STORE = [
  IMPORT_PG,
  'const pool = new Pool();',
  'export async function load(id: number) {',
  "  return pool.query('SELECT name FROM users WHERE id = $1', [id]);",
  '}',
  'export async function loadMany(ids: number[]) {',
  "  return pool.query('SELECT name FROM users WHERE id = ANY($1)', [ids]);",
  '}',
].join('\n');

/** Findings for `src/api.ts` (its lines) audited beside the store module. */
const withStore = (...api: string[]) => findings({ '/p/src/store.ts': STORE, '/p/src/api.ts': api.join('\n') });

async function findings(files: Record<string, string>) {
  const found = await runLoopQueriesSlice(
    Object.entries(files).map(([path, content]) => ({ path, content })), undefined, 'postgres');
  return found.map((f) => ({ file: f.file, line: f.line, message: f.message }));
}

describe('loop-query follows a TypeScript call out of the loop', () => {
  it('names the call and the query it reaches in the same file', async () => {
    const found = await findings({
      '/p/src/store.ts': [STORE,
        'export async function all(ids: number[]) {',
        '  for (const id of ids) {',
        '    await load(id);',
        '  }',
        '}'].join('\n'),
    });
    expect(found).toHaveLength(1);
    expect(found[0].line).toBe(11);
    expect(found[0].message).toContain('loop at line 10');
    expect(found[0].message).toContain('load, query at src/store.ts:4');
  });

  it('names the query an imported helper runs, for a loop calling it directly', async () => {
    const found = await withStore(
        "import { load as loadUser } from './store';",
        EACH,
        '  for (const id of ids) {',
        '    await loadUser(id);',
        '  }',
        '}',
    );
    expect(found.map((f) => [f.file, f.line])).toEqual([['/p/src/api.ts', 4]]);
    expect(found[0].message).toContain('loop at line 3');
    expect(found[0].message).toContain('load, query at src/store.ts:4');
  });

  it('follows a helper that calls an imported query function', async () => {
    // A loop calling the imported query function itself is already a direct
    // finding (cross-file provenance reads it as a query); one call further out
    // is what following the call adds.
    const found = await withStore(
        "import { load as fetchUser } from './store';",
        'async function user(id: number) { const r = await fetchUser(id); return r.rows[0]; }',
        EACH,
        '  return Promise.all(ids.map((id) => user(id)));',
        '}',
    );
    expect(found.map((f) => [f.file, f.line])).toEqual([['/p/src/api.ts', 4]]);
    expect(found[0].message).toContain('user, query at src/api.ts:2');
  });

  it('follows a call through this to a method of the same class', async () => {
    const found = await findings({
      '/p/src/svc.ts': [
        IMPORT_PG,
        'export class Users {',
        '  private db = new Pool();',
        '  async all(ids: number[]) {',
        '    for (const id of ids) await this.one(id);',
        '  }',
        '  async one(id: number) {',
        "    return this.db.query('SELECT name FROM users WHERE id = $1', [id]);",
        '  }',
        '}',
      ].join('\n'),
    });
    expect(found.map((f) => f.line)).toEqual([5]);
    expect(found[0].message).toContain('Users.one, query at src/svc.ts:8');
  });

  it('is clean when the loop only collects ids for one batched call', async () => {
    expect(await withStore(
        "import { loadMany } from './store';",
        'export async function batched(rows: { id: number }[]) {',
        '  const ids: number[] = [];',
        '  for (const r of rows) ids.push(r.id);',
        '  return loadMany(ids);',
        '}',
    )).toEqual([]);
  });

  it('does not follow a call on a value whose type it cannot see', async () => {
    expect(await withStore(
        'export async function each(svc: any, ids: number[]) {',
        '  for (const id of ids) await svc.load(id);',
        '}',
    )).toEqual([]);
  });
});

describe('a TypeScript helper that returns a held value first', () => {
  const loopOver = (helper: string[]) => ({
    '/p/src/users.ts': [
      IMPORT_PG,
      'const pool = new Pool();',
      'const cache = new Map<number, string>();',
      ...helper,
      'export async function all(ids: number[]) {',
      '  for (const id of ids) await name(id);',
      '}',
    ].join('\n'),
  });
  const QUERY = "  const r = await pool.query('SELECT name FROM users WHERE id = $1', [id]);";

  it('is clean when the helper returns a cached value before it queries', async () => {
    expect(await findings(loopOver([
      NAME_FN,
      '  const hit = cache.get(id);',
      '  if (hit !== undefined) return hit;',
      QUERY,
      '  cache.set(id, r.rows[0].name);',
      RETURN_NAME,
      '}',
    ]))).toEqual([]);
    expect(await findings(loopOver([
      NAME_FN,
      '  if (cache.has(id)) return cache.get(id)!;',
      QUERY,
      RETURN_NAME,
      '}',
    ]))).toEqual([]);
  });

  it('is still reported when the query runs before the cache check', async () => {
    expect((await findings(loopOver([
      NAME_FN,
      QUERY,
      '  if (cache.has(id)) return cache.get(id)!;',
      RETURN_NAME,
      '}',
    ]))).map((f) => f.line)).toEqual([10]);
  });
});

describe('TypeScript loops that do not repeat a call per item', () => {
  it('is clean for a loop stepping by a batch, and for a polling loop that walks no data', async () => {
    expect(await withStore(
        "import { loadMany } from './store';",
        'async function chunk(ids: number[]) { return loadMany(ids); }',
        'export async function batched(ids: number[], size: number) {',
        '  for (let i = 0; i < ids.length; i += size) await chunk(ids.slice(i, i + size));',
        '}',
        'export async function poll(running: () => boolean) {',
        '  while (running()) await chunk([]);',
        '}',
    )).toEqual([]);
  });

  it('is clean for a call on a branch for one named key, and for a loop inside a transaction', async () => {
    expect(await withStore(
        "import { load } from './store';",
        'export async function byKind(kinds: Map<string, number>, db: { transaction(f: () => void): () => void }) {',
        '  for (const [kind, id] of kinds) {',
        "    switch (kind) { case 'user': await load(id); break; }",
        "    if (kind === 'admin') await load(id);",
        '  }',
        '  db.transaction(() => { for (const id of kinds.values()) load(id); })();',
        '}',
    )).toEqual([]);
  });

  it('still reports a call on a branch the loop takes for many items', async () => {
    expect((await withStore(
        "import { load } from './store';",
        'export async function active(ids: number[], on: Set<number>) {',
        '  for (const id of ids) if (on.has(id)) await load(id);',
        '}',
    )).map((f) => f.line)).toEqual([3]);
  });

  it('still reports a query written in a loop stepping by one', async () => {
    expect((await findings({
      '/p/src/each.ts': [STORE,
        EACH,
        '  for (let i = 0; i < ids.length; i += 1) await pool.query("DELETE FROM users WHERE id = $1", [ids[i]]);',
        '}'].join('\n'),
    })).map((f) => f.line)).toEqual([10]);
  });
});
