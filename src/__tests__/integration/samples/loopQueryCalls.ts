/**
 * loop-query regression cases for TypeScript loops that reach a query through a
 * call: the called function's query is named, and the loops that do not repeat
 * a call per item stay quiet. Each was a unit spec (ts-loop-query-follows-calls).
 */
import type { CaseSample, CaseSamples } from './types.js';

/** The pg driver: the dialect the store's `$1` placeholders are read in. */
const PG = { pg: '^8.11.0' };

/** A store module: one query per id, and one batched query over many ids. */
const STORE = `import { Pool } from 'pg';
const pool = new Pool();
export async function load(id: number) {
  return pool.query('SELECT name FROM users WHERE id = $1', [id]);
}
export async function loadMany(ids: number[]) {
  return pool.query('SELECT name FROM users WHERE id = ANY($1)', [ids]);
}
`;

/** A module exporting its query function only through clauses: as `find`, and as the default. */
const ROWS = `import { Pool } from 'pg';
const pool = new Pool();
async function fetchRow(id: number) {
  return pool.query('SELECT name FROM users WHERE id = $1', [id]);
}
export { fetchRow as find, fetchRow as default };
`;

/** A case in `api.ts`, audited beside the store module. */
const withStore = (name: string, code: string, extra: Partial<CaseSample> = {}): CaseSample => ({
  name, path: 'api.ts', code, files: { 'store.ts': STORE }, ownProject: true, dependencies: PG, ...extra,
});

/** A case in one file of its own. */
const alone = (name: string, path: string, code: string, extra: Partial<CaseSample> = {}): CaseSample => ({
  name, path, code, ownProject: true, dependencies: PG, ...extra,
});

/** A users module whose loop calls `name(id)`, a helper written by `helper`. */
const loopOverName = (helper: string): string => `import { Pool } from 'pg';
const pool = new Pool();
const cache = new Map<number, string>();
${helper}
export async function all(ids: number[]) {
  for (const id of ids) await name(id);
}
`;

/** The helper's query line. */
const QUERY = "  const r = await pool.query('SELECT name FROM users WHERE id = $1', [id]);";

/** loop-query cases for loops that reach a query through a call; merged into the harness's case table. */
export const LOOP_QUERY_CALL_CASES: CaseSamples = {
  'loop-query': {
    invalid: [
      alone('a loop calling a same-file function names the call and its query', 'store.ts', `${STORE}export async function all(ids: number[]) {
  for (const id of ids) {
    await load(id);
  }
}
`, { count: 1, mentions: ['loop at line 10', 'load, query at src/store.ts:4'] }),
      withStore('a loop calling an imported helper directly names the query it runs', `import { load as loadUser } from './store';
export async function each(ids: number[]) {
  for (const id of ids) {
    await loadUser(id);
  }
}
`, { count: 1, mentions: ['loop at line 3', 'load, query at src/store.ts:4'] }),
      // The module exports its query function only under other names: as `find`, and as its default.
      withStore('a loop calling a function its module exports under another name names the query', `import { find } from './rows';
import findDefault from './rows';
export async function each(ids: number[]) {
  for (const id of ids) {
    await find(id);
  }
  for (const id of ids) {
    await findDefault(id);
  }
}
`, { count: 2, mentions: ['loop at line 4', 'loop at line 7', 'fetchRow, query at src/rows.ts:4'], files: { 'store.ts': STORE, 'rows.ts': ROWS } }),
      withStore('a helper calling an imported query function is followed', `import { load as fetchUser } from './store';
async function user(id: number) { const r = await fetchUser(id); return r.rows[0]; }
export async function each(ids: number[]) {
  return Promise.all(ids.map((id) => user(id)));
}
`, { count: 1, mentions: ['user, query at src/api.ts:2'] }),
      alone('a call through this reaches a method of the same class', 'svc.ts', `import { Pool } from 'pg';
export class Users {
  private db = new Pool();
  async all(ids: number[]) {
    for (const id of ids) await this.one(id);
  }
  async one(id: number) {
    return this.db.query('SELECT name FROM users WHERE id = $1', [id]);
  }
}
`, { count: 1, mentions: ['Users.one, query at src/svc.ts:8'] }),
      alone('a helper that queries before its cache check is still reported', 'users.ts', loopOverName(`async function name(id: number) {
${QUERY}
  if (cache.has(id)) return cache.get(id)!;
  return r.rows[0].name;
}`), { count: 1 }),
      withStore('a call on a branch the loop takes for many items is still reported', `import { load } from './store';
export async function active(ids: number[], on: Set<number>) {
  for (const id of ids) if (on.has(id)) await load(id);
}
`, { count: 1 }),
      alone('a query written in a loop stepping by one is still reported', 'each.ts', `${STORE}export async function each(ids: number[]) {
  for (let i = 0; i < ids.length; i += 1) await pool.query("DELETE FROM users WHERE id = $1", [ids[i]]);
}
`, { count: 1 }),
    ],
    valid: [
      withStore('a loop that only collects ids for one batched call', `import { loadMany } from './store';
export async function batched(rows: { id: number }[]) {
  const ids: number[] = [];
  for (const r of rows) ids.push(r.id);
  return loadMany(ids);
}
`),
      withStore('a call on a value whose type is not visible is not followed', `export async function each(svc: any, ids: number[]) {
  for (const id of ids) await svc.load(id);
}
`),
      alone('a helper that returns a cached value before it queries', 'users.ts', loopOverName(`async function name(id: number) {
  const hit = cache.get(id);
  if (hit !== undefined) return hit;
${QUERY}
  cache.set(id, r.rows[0].name);
  return r.rows[0].name;
}`)),
      alone('a helper whose cache check returns first, by has/get', 'users.ts', loopOverName(`async function name(id: number) {
  if (cache.has(id)) return cache.get(id)!;
${QUERY}
  return r.rows[0].name;
}`)),
      withStore('a loop stepping by a batch, and a polling loop that walks no data', `import { loadMany } from './store';
async function chunk(ids: number[]) { return loadMany(ids); }
export async function batched(ids: number[], size: number) {
  for (let i = 0; i < ids.length; i += size) await chunk(ids.slice(i, i + size));
}
export async function poll(running: () => boolean) {
  while (running()) await chunk([]);
}
`),
      withStore('a call on a branch for one named key, and a loop inside a transaction', `import { load } from './store';
export async function byKind(kinds: Map<string, number>, db: { transaction(f: () => void): () => void }) {
  for (const [kind, id] of kinds) {
    switch (kind) { case 'user': await load(id); break; }
    if (kind === 'admin') await load(id);
  }
  db.transaction(() => { for (const id of kinds.values()) load(id); })();
}
`),
    ],
  },
};
