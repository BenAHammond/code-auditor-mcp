/**
 * Card `a-wrapper-parameter-sent-to-a-handles-sql-argument-is-checked-at-its-callers`.
 * The third sink of a wrapper's SQL parameter (spike
 * `sql-passed-to-a-wrapper-by-identifier-is-unseen`): a function a bare call
 * reaches that sends its own parameter as the SQL argument of a call on a proven
 * DB handle (`raw(db, sql)` → `db.prepare(sql)`) learns that parameter as a SQL
 * position, exactly as the D1 REST sink and the forwarding sink do. A bare call
 * to it is checked at that position only: an unreadable argument there is
 * reported naming that argument, a literal there is parsed. The in-body
 * `db.prepare(sql)` is then a pass-through, not a second report.
 *
 * The handle here is proven by its declared type alone (`db: D1Database`, with
 * `@cloudflare/workers-types` declared) — no literal SQL on `db` anywhere — so the
 * wrapper is learned from the sink itself. The first two `describe` blocks are
 * the card's two criteria, by name.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { createAuditRunner } from '../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'prepare-sink-fixture',
    version: '1.0.0',
    type: 'module',
    devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
  }),
  'src/raw.ts': [
    `export async function raw(db: D1Database, sql: string) {`,
    `  return db.prepare(sql).all();`,
    `}`,
    ``,
  ].join('\n'),
  // A file whose DB access is partly unreadable withholds its lifecycle claims,
  // so the unreadable caller and the literal caller sit in their own files.
  'src/f.ts': [
    `import { raw } from "./raw.js";`,
    `export async function f(db: D1Database, parts: string[]) {`,
    `  return raw(db, parts.join(" UNION "));`,
    `}`,
    ``,
  ].join('\n'),
  'src/g.ts': [
    `import { raw } from "./raw.js";`,
    `export async function g(db: D1Database) {`,
    `  return raw(db, "SELECT a FROM tasks");`,
    `}`,
    ``,
  ].join('\n'),
  // Not sinks: a method (reached through its receiver, never by a bare call), a
  // closure the wrapper returns, a bind value on a prepared statement, and the
  // handle passed back to its own member (recall thesis-engine.ts
  // `db.all.bind(db)`) — `bound(env.DB)` is not a SQL position.
  'src/shapes.ts': [
    `export function store(db: D1Database) {`,
    `  return {`,
    `    all: async (sql: string) => (await db.prepare(sql).all()).results,`,
    `  };`,
    `}`,
    `export function query(db: D1Database) {`,
    `  return async (sql: string) => db.prepare(sql).all();`,
    `}`,
    `export async function byId(db: D1Database, id: string) {`,
    `  return db.prepare("SELECT a FROM probes WHERE id = ?").bind(id).first();`,
    `}`,
    `export async function lookup(db: D1Database, key: string) {`,
    `  return byId(db, key.trim());`,
    `}`,
    `export async function bound(db: D1Database) {`,
    `  return run(db.all.bind(db));`,
    `}`,
    `declare function run(f: unknown): unknown;`,
    `export async function boundCaller(env: { DB: D1Database }) {`,
    `  return bound(env.DB);`,
    `}`,
    ``,
  ].join('\n'),
};

/** Lines. */
const F_CALL_LINE = 3; // src/f.ts raw(db, parts.join(" UNION "))
const G_CALL_LINE = 3; // src/g.ts raw(db, "SELECT a FROM tasks")
const RAW_PREPARE_LINE = 2; // src/raw.ts db.prepare(sql)
const BY_ID_CALL_LINE = 13; // src/shapes.ts byId(db, key.trim())
const BOUND_CALL_LINE = 20; // src/shapes.ts bound(env.DB)

let unresolved: { file: string; line: number; identifier: string }[] = [];
let readNeverWritten: string[] = [];

beforeAll(async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ca-prepare-sink-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false } as any).run();
    const diagnostics = ((result.metadata as any)?.diagnostics ?? []) as any[];
    unresolved = diagnostics
      .filter((d) => d.kind === 'unresolved-query' && typeof d.file === 'string')
      .map((d) => ({ file: (d.file as string).slice(tmp.length + 1), line: d.line as number, identifier: d.details?.identifier as string }))
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    const violations = Object.values((result as any).analyzerResults ?? {}).flatMap((r: any) => r.violations ?? []);
    readNeverWritten = [
      ...new Set(
        violations
          .filter((v: any) => typeof v.rule === 'string' && /read-never-written/.test(v.rule))
          .map((v: any) => String(v.message).match(/Table '([^']+)'/)?.[1] ?? ''),
      ),
    ].sort();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

describe('Unreadable SQL into a handle wrapper', () => {
  it('one unresolved-query names raw(db, parts.join(…)), naming its second argument', () => {
    expect(unresolved.filter((d) => d.file === 'src/f.ts')).toEqual([
      { file: 'src/f.ts', line: F_CALL_LINE, identifier: 'parts.join(" UNION ")' },
    ]);
  });

  it('the in-body db.prepare(sql) is a pass-through, not a second report', () => {
    expect(unresolved.filter((d) => d.file === 'src/raw.ts')).toEqual([]);
    expect(unresolved.map((d) => `${d.file}:${d.line}`)).not.toContain(`src/raw.ts:${RAW_PREPARE_LINE}`);
  });
});

describe('Literal SQL into a handle wrapper', () => {
  it('table tasks (the criterion\'s t) is recorded as read', () => {
    expect(readNeverWritten).toContain('tasks');
  });

  it('no unresolved-query names raw(db, "SELECT a FROM tasks")', () => {
    expect(unresolved.filter((d) => d.file === 'src/g.ts')).toEqual([]);
    expect(unresolved.map((d) => `${d.file}:${d.line}`)).not.toContain(`src/g.ts:${G_CALL_LINE}`);
  });
});

describe('Functions that are not handle-sink wrappers', () => {
  it('a method and a returned closure keep their in-body report; a bind value and a handle passed to its own member teach nothing', () => {
    const shapes = unresolved.filter((d) => d.file === 'src/shapes.ts');
    expect(shapes).toEqual(expect.arrayContaining([
      { file: 'src/shapes.ts', line: 3, identifier: 'sql' },
      { file: 'src/shapes.ts', line: 7, identifier: 'sql' },
    ]));
    // byId(db, key.trim()) / bound(env.DB): no learned SQL position, so no caller report.
    expect(shapes.map((d) => d.line)).not.toContain(BY_ID_CALL_LINE);
    expect(shapes.map((d) => d.line)).not.toContain(BOUND_CALL_LINE);
  });
});
