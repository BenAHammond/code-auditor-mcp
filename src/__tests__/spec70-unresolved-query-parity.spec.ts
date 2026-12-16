/**
 * Spec 70 1b — the corpus `unresolved-query` reduction, parity-pinned.
 *
 * The legacy `schema-code` visitor emitted `checkUnresolvedQueries` for every
 * DB-call `findTableReferences` admitted via `dbCallVerdict` (i.e.
 * `identifyHandle` said "DB handle" — since card
 * a-map-lookup-by-identifier-is-not-an-unresolved-query, `handle` only: an
 * unresolvable identifier argument carries no SQL evidence, so an `unproven`
 * receiver is not admitted)
 * but whose SQL argument was held in an identifier `resolveQuerySql` could not
 * statically resolve (imported constant, computed expression, call result). The
 * collapse re-derives that surface with no AST: `extractSchemaUsageCandidates`
 * carries the raw `unresolved` record on each `DbCallCandidate`, and the corpus
 * producer re-admits it through `identifyHandle` — dropping any call whose
 * receiver is not a DB handle — so a non-DB receiver (`page.$`, `$('.foo')`)
 * never emits `unresolved-query`. The guarantee is:
 *
 *   classifyUnresolvedQuerySites(schema-usage-candidates, within-file-provenance,
 *     receiver-provenance, receiver-activity, dialect)
 *   ≡ findTableReferences(ast, …, { provenanceContext }).unresolved
 *
 * — byte-identical (identifier + call-site location), for every fixture. When the
 * second parse is deleted, this is the proof the corpus producer re-derives the
 * old `unresolved-query` diagnostic set. It is the `unresolved` sibling of
 * `spec68-schema-parity` (which pins the resolved table references) and leans on
 * `spec70-classify-build-provenance-parity` + `spec70-receiver-provenance-parity`
 * for the provenance halves both sides share.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { parseFile } from '../languages/adapterBridge.js';
import type { LanguageAdapter } from '../languages/types.js';
import { buildProvenanceContext } from '../analyzers/provenance.js';
import { findTableReferences } from '../analyzers/universal/schema/codeAnalysis.js';
import { DEFAULT_SCHEMA_CONFIG } from '../analyzers/universal/schema/config.js';
import type { Dialect } from '../mcp-tools/discoveryQueries.js';
import { extractSchemaUsageCandidates } from '../phase/schemaUsageCandidates.js';
import { extractWithinFileProvenance, evidenceToFact } from '../phase/withinFileProvenance.js';
import { extractImportSpecifiers } from '../phase/importSpecifiers.js';
import { extractExportSymbols } from '../phase/exportSymbols.js';
import { extractGoPackageBindings } from '../phase/goPackageBindings.js';
import { extractReceiverActivity } from '../phase/receiverActivity.js';
import { computeReceiverProvenance } from '../phase/receiverProvenance.js';
import { classifyUnresolvedQuerySites } from '../phase/receiverConsumers.js';
import type { AstFile, ReceiverProvenanceFact } from '../phase/types.js';

let adapter: LanguageAdapter;

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  adapter = LanguageRegistry.getInstance().getAdapterForFile('parity.ts')!;
  if (!adapter) throw new Error('TypeScript adapter not registered');
}, 30_000);

/** Canonical `unresolved` multiset — sorted (identifier, line, column). */
function canonUnresolved(
  records: readonly { identifier: string; location: { line: number; column: number } }[],
): string {
  return JSON.stringify(
    records
      .map((r) => [r.identifier, r.location.line, r.location.column] as const)
      .sort((a, b) => {
        const ka = JSON.stringify(a);
        const kb = JSON.stringify(b);
        return ka < kb ? -1 : 1;
      }),
  );
}

/** Run both sides and return the canonical unresolved multisets. */
const FIXTURE_PATH = '/fixture/parity.ts';

function both(src: string, dialect: Dialect | null): { expected: string; actual: string } {
  const ast = parseFile(FIXTURE_PATH, src)!;
  const file: AstFile = {
    file: FIXTURE_PATH,
    format: 'typescript',
    source: src,
    ast,
    adapter,
  };
  try {
    // The four additive file facts + receiver activity, once.
    const candidates = extractSchemaUsageCandidates(file);
    const withinFacts = extractWithinFileProvenance(file);
    const importFacts = extractImportSpecifiers(file);
    const exportFacts = extractExportSymbols(file);
    const goPackageFacts = extractGoPackageBindings(file);
    const activityFacts = extractReceiverActivity(file);

    // The cross-file fixed point — the seed both sides read (empty for a
    // self-contained fixture, so it is exactly the within-file provenance).
    const { fileProvenance, unresolvedImports } = computeReceiverProvenance(
      withinFacts,
      importFacts,
      exportFacts,
      goPackageFacts,
      undefined,
    );
    const seed = fileProvenance.get(FIXTURE_PATH) ?? new Map();

    // Legacy side: the same seed threaded into `buildProvenanceContext`, then the
    // DB-call strategy of `findTableReferences` (admission via `dbCallVerdict`
    // → `identifyHandle`, SQL resolution via `resolveQuerySql`).
    const provenanceContext = buildProvenanceContext(ast, adapter, src, {
      mode: 'hybrid',
      dbBindingNames: DEFAULT_SCHEMA_CONFIG.dbBindingNames,
      dbWrapperNames: DEFAULT_SCHEMA_CONFIG.dbWrapperNames,
      seedProvenance: seed,
      sqlDialect: dialect,
    });
    const legacyUnresolved = findTableReferences(ast, adapter, src, {
      config: { ...DEFAULT_SCHEMA_CONFIG, sqlDialect: dialect },
      provenanceContext,
    }).unresolved;

    // Phase side: the serialized fixed point fact, then the corpus reduction.
    const provenanceFact: ReceiverProvenanceFact = {
      files: [...fileProvenance.entries()].map(([f, prov]) => ({
        file: f,
        provenance: [...prov.values()].map(evidenceToFact),
      })),
      unresolvedImports: unresolvedImports.map((u) => ({ importer: u.importer, source: u.source, names: u.names })),
    };
    const phaseUnresolved = classifyUnresolvedQuerySites(candidates, {
      withinFacts,
      goPackageFacts: [],
      provenance: provenanceFact,
      activityFacts,
      sqlDialect: dialect,
    });

    return {
      expected: canonUnresolved(legacyUnresolved),
      actual: canonUnresolved(phaseUnresolved),
    };
  } finally {
    ast.dispose?.();
  }
}

function expectParity(src: string, dialect: Dialect | null = 'sqlite'): void {
  const { expected, actual } = both(src, dialect);
  expect(actual).toBe(expected);
}

describe('Spec 70 1b — classifyUnresolvedQuerySites ≡ findTableReferences().unresolved', () => {
  it('a provenanced handle with an imported SQL constant emits one unresolved record', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
import { UPSERT_SQL } from './queries';
const db = new Database(':memory:');
db.prepare(UPSERT_SQL);
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([['UPSERT_SQL', 4, 1]]);
  });

  it('a provenanced handle with a direct string argument emits no unresolved record', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
const db = new Database(':memory:');
db.prepare('SELECT * FROM users');
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([]);
  });

  it('a type-annotated D1Database param with no declared type package (unproven) emits no unresolved record — an identifier argument is not DB-call evidence', () => {
    const { expected, actual } = both(
      `import { UPSERT_SQL } from './queries';
export function getUser(db: D1Database) {
  return db.prepare(UPSERT_SQL);
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([]);
  });

  it('an unbound global receiver (no declaration) is `not-handle` and never emits unresolved-query, even with an unresolvable SQL', () => {
    const { expected, actual } = both(
      `import { IMPORTED_SQL } from './queries';
export function run() {
  return db.query(IMPORTED_SQL);
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([]);
  });

  it('a structured literal argument is neither SQL nor unresolved on either side', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
const db = new Database(':memory:');
db.exec(['CREATE TABLE a (id INT)', 'CREATE TABLE b (id INT)']);
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([]);
  });

  it('a SQL argument on env.DB proves env.DB, not env.BOARD: room.get(id) is not reported on either side', () => {
    const { expected, actual } = both(
      `import { UPSERT_SQL } from './queries';
export async function handle(env: Env, name: string) {
  await env.DB.prepare('SELECT name FROM tasks').all();
  await env.DB.prepare(UPSERT_SQL).run();
  const room = env.BOARD;
  return room.get(room.idFromName(name));
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([['UPSERT_SQL', 4, 9]]);
  });

  it('a declared Map field is not a handle though the name is provenanced elsewhere in the file', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
import { RAW_SQL } from './queries';
const db = new Database(':memory:');
interface Board { cards: Map<string, string> }
export function stray(before: Board, name: string) {
  return before.cards.get(name);
}
export function load() {
  const before = db;
  return before.prepare(RAW_SQL);
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([['RAW_SQL', 10, 10]]);
  });

  it('a bare call to a DB wrapper with identifier arguments emits no unresolved record on either side', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
import { RAW_SQL } from './queries';
const db = new Database(':memory:');
function rowsUnder(handle: unknown, project: string) {
  return db.prepare('SELECT project FROM tasks').all().length;
}
export function flow(probe: string) {
  rowsUnder(db, probe);
  return db.prepare(RAW_SQL);
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([['RAW_SQL', 9, 10]]);
  });
  it('a bind call chained on a prepared statement emits no unresolved record for its bind values on either side', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
import { RAW_SQL } from './queries';
const db = new Database(':memory:');
const LOOKUP = 'SELECT project FROM tasks WHERE name = ?';
export function flow(at: number, runner: string, named: string, x: string) {
  db.prepare('UPDATE handlers SET last_seen_at = ? WHERE name = ?').bind(at, runner).run();
  db.prepare(LOOKUP).bind(named).get();
  return db.prepare(RAW_SQL).bind(x).all();
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([['RAW_SQL', 8, 10]]);
  });
  it('the rows a DB wrapper returns are not a handle on either side; a factory result still is', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
import { RAW_SQL } from './queries';
const db = new Database(':memory:');
function rowsOf(project: string) { return db.prepare('SELECT name FROM tasks WHERE project = ?').all(project); }
function open() { return new Database(':memory:'); }
export function flow(project: string, from: number) {
  const rows = rowsOf(project);
  rows.slice(from);
  const other = open();
  return other.prepare(RAW_SQL);
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([['RAW_SQL', 10, 10]]);
  });
  it('an identifier built from statements on the same handle is not an SQL position on either side', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
import { RAW_SQL } from './queries';
import { build } from './build';
const db = new Database(':memory:');
const other = new Database(':memory:');
export function flow(xs: string[]) {
  const ups = xs.map((x) => db.prepare('UPDATE t SET a = ? WHERE b = ?').bind(x, x));
  db.batch(ups);
  const raws = xs.map((x) => db.prepare(RAW_SQL).bind(x));
  db.batch(raws);
  const elsewhere = xs.map((x) => other.prepare('UPDATE t SET a = ?').bind(x));
  db.batch(elsewhere);
  const built = build(xs);
  db.batch(built);
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([['RAW_SQL', 9, 30], ['built', 14, 3], ['elsewhere', 12, 3]]);
  });
  it('a bare call to a D1 REST wrapper is read at its learned SQL parameter on either side', () => {
    const { expected, actual } = both(
      `import { RAW_SQL } from './queries';
const COUNT = 'SELECT count(*) FROM tasks';
async function boardQuery(db: { url: string }, sql: string, params: string[] = []) {
  const res = await fetch(\`\${db.url}/d1/database/x/raw\`, { method: 'POST', body: JSON.stringify({ sql, params }) });
  return res.json();
}
export async function flow(db: { url: string }, tables: string[], probe: string) {
  await boardQuery(db, 'SELECT name FROM projects');
  await boardQuery(db, COUNT, [probe]);
  await boardQuery(db, tables.join(' UNION '));
  await boardQuery(db, RAW_SQL);
  // \`probe\` is flow's own parameter: a pass-through, checked at flow's callers.
  await boardQuery(db, probe);
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([['RAW_SQL', 11, 9], ["tables.join(' UNION ')", 10, 9]]);
  });
  it('a constant bound to a conditional of literal SQL is read, and one with an unreadable branch is reported, on either side', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
const db = new Database(':memory:');
async function boardQuery(h: { url: string }, sql: string) {
  const res = await fetch(\`\${h.url}/d1/database/x/raw\`, { method: 'POST', body: JSON.stringify({ sql }) });
  return res.json();
}
export function flow(c: boolean, parts: string[], h: { url: string }) {
  const lit = c ? 'SELECT a FROM t1' : 'SELECT a FROM t2';
  db.prepare(lit).all();
  const mixed = c ? 'SELECT a FROM t3' : parts.join(' ');
  db.prepare(mixed).all();
  boardQuery(h, lit);
  boardQuery(h, c ? 'SELECT a FROM t4' : 'SELECT a FROM t5');
  boardQuery(h, mixed);
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([['mixed', 11, 3], ['mixed', 14, 3]]);
  });
  it('a parameter sent to a proven handle\'s SQL argument is learned, checked at the callers, and a pass-through in the body, on either side', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
const db = new Database(':memory:');
function raw(sql: string, x: number) {
  return db.prepare(sql).all(x);
}
const rows = (sql: string) => db.prepare(sql).all();
export const store = { all: (sql: string) => db.prepare(sql).all() };
export function flow(parts: string[], n: number) {
  raw('SELECT a FROM tasks', n);
  raw(parts.join(' UNION '), n);
  rows(parts.join(' '));
  return db.prepare('SELECT a FROM probes WHERE id = ?').bind(n).all();
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([['parts.join(\' \')', 11, 3], ['parts.join(\' UNION \')', 10, 3], ['sql', 7, 46]]);
  });
  it('a use resolves to the binding it reads, not a same-named const in a sibling function, on either side', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
const db = new Database(':memory:');
async function boardQuery(h: { url: string }, sql: string) {
  const res = await fetch(\`\${h.url}/d1/database/x/raw\`, { method: 'POST', body: JSON.stringify({ sql }) });
  return res.json();
}
export function seeded(seeds: { sql: string }[], h: { url: string }) {
  for (const { sql } of seeds) db.prepare(sql).run();
  for (const { sql } of seeds) boardQuery(h, sql);
}
export function sibling() {
  const sql = 'SELECT a FROM other_t';
  db.prepare(sql).all();
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([['sql', 8, 32], ['sql', 9, 32]]);
  });
  it('an inline conditional SQL argument is read when every branch is a literal and reported otherwise, on either side', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
const db = new Database(':memory:');
export function flow(c: boolean, parts: string[], x: number) {
  db.prepare(c ? 'SELECT a FROM t1' : 'SELECT a FROM t2').bind(x).all();
  db.prepare((c ? 'SELECT a FROM t3' : parts.join(' '))).bind(x).all();
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([["(c ? 'SELECT a FROM t3' : parts.join(' '))", 5, 3]]);
  });
  it('a handle passed to its own member is not SQL, on either side', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
const db = new Database(':memory:');
declare function run(q: unknown): unknown;
export function flow(parts: string[]) {
  run(db.all.bind(db));
  run((db).get.bind(db));
  const q = parts.join(' ');
  db.prepare(q).all();
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([['q', 8, 3]]);
  });
  it('a concatenated SQL argument is read when every operand is known and reported whole otherwise, on either side', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
const db = new Database(':memory:');
const TAIL = ' UNION ALL SELECT 1 FROM t3';
export function flow(candidate: string, clause: string) {
  db.prepare('SELECT 1 FROM users WHERE a = ? ' + 'UNION ALL SELECT 1 FROM anon_sessions').bind(candidate).get();
  db.prepare('SELECT 1 FROM t2' + TAIL).bind(candidate).get();
  db.prepare('SELECT 1 FROM t4 WHERE ' + clause).bind(candidate).get();
  const MID = ' UNION ALL SELECT 1 FROM t5 WHERE ' + clause + ' LIMIT 1';
  db.prepare('SELECT 1 FROM t6' + MID).bind(candidate).get();
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    // MID starts and ends with a quote but is not one literal: unreadable.
    expect(JSON.parse(actual)).toEqual([["'SELECT 1 FROM t4 WHERE ' + clause", 7, 3], ["'SELECT 1 FROM t6' + MID", 9, 3]]);
  });
  it('a parameter forwarded into a wrapper\'s SQL parameter is a pass-through, checked at the outer caller, on either side', () => {
    const { expected, actual } = both(
      `async function refused(db: { url: string }, sql: string) {
  return boardQuery(db, sql);
}
async function boardQuery(db: { url: string }, sql: string) {
  const res = await fetch(\`\${db.url}/d1/database/x/raw\`, { method: 'POST', body: JSON.stringify({ sql }) });
  return res.json();
}
export async function flow(db: { url: string }, parts: string[]) {
  await refused(db, 'SELECT name FROM projects');
  await refused(db, parts.join(' UNION '));
  return [(q: string) => boardQuery(db, q)];
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([['parts.join(\' UNION \')', 10, 9], ['q', 11, 26]]);
  });
  it('a constant bound to a concatenation, and a conditional composed with a concatenation, are read by one reader on either side', () => {
    const { expected, actual } = both(
      `import Database from 'better-sqlite3';
const db = new Database(':memory:');
const TAIL = ' UNION ALL SELECT 1 FROM t3';
export function flow(candidate: string, clause: string, c: boolean) {
  const S = 'SELECT 1 FROM t1 ' + "UNION ALL SELECT 1 FROM t2";
  db.prepare(S).bind(candidate).get();
  const T = 'SELECT 1 FROM t4' + TAIL;
  db.prepare(T).bind(candidate).get();
  db.prepare('SELECT 1 FROM t5 ' + (c ? 'WHERE a = ?' : 'WHERE b = ?')).bind(candidate).get();
  db.prepare(c ? 'SELECT 1 FROM t6 ' + 'WHERE a = ?' : 'SELECT 1 FROM t7').bind(candidate).get();
  const U = 'SELECT 1 FROM t8 WHERE ' + clause + ' LIMIT 1';
  db.prepare(U).bind(candidate).get();
  db.prepare('SELECT 1 FROM t9 ' + (c ? 'WHERE a = ?' : clause)).bind(candidate).get();
  db.prepare('SELECT 1 FROM t10' + (c ? ' /*1*/' : '') + (c ? ' /*2*/' : '') + (c ? ' /*3*/' : '') + (c ? ' /*4*/' : '') + (c ? ' /*5*/' : '') + (c ? ' /*6*/' : '')).get();
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    // U was silently read as one literal by unquoting its initializer text.
    expect(JSON.parse(actual)).toEqual([
      ["'SELECT 1 FROM t10' + (c ? ' /*1*/' : '') + (c ? ' /*2*/' : '') + (c ? ' /*3*/'…", 14, 3],
      ["'SELECT 1 FROM t9 ' + (c ? 'WHERE a = ?' : clause)", 13, 3],
      ['U', 12, 3],
    ]);
  });
  it('a wrapper\'s SQL position reads a composed value as the direct call does, on either side', () => {
    const { expected, actual } = both(
      `async function boardQuery(db: { url: string }, sql: string) {
  const res = await fetch(\`\${db.url}/d1/database/x/raw\`, { method: 'POST', body: JSON.stringify({ sql }) });
  return res.json();
}
export async function flow(db: { url: string }, c: boolean, clause: string) {
  const S = 'SELECT name FROM projects ' + (c ? 'WHERE a = 1' : '');
  await boardQuery(db, S);
  await boardQuery(db, 'SELECT name FROM tasks ' + (c ? 'WHERE a = 1' : clause));
  const U = 'SELECT name FROM tasks WHERE ' + clause;
  await boardQuery(db, U);
}
`,
      'sqlite',
    );
    expect(actual).toBe(expected);
    expect(JSON.parse(actual)).toEqual([
      ["'SELECT name FROM tasks ' + (c ? 'WHERE a = 1' : clause)", 8, 9],
      ['U', 10, 9],
    ]);
  });
});
