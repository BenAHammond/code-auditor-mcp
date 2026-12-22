/**
 * Card `a-constant-bound-to-a-ternary-of-literal-sql-is-read`. A local constant
 * initialized to `cond ? "<SQL>" : "<SQL>"` holds one of two statically known
 * statements: each branch is parsed as SQL and its tables feed the lifecycle
 * rules, and the call is not reported as unresolved-query. A conditional with a
 * branch the auditor cannot read (`parts.join(" ")`) is still reported, naming
 * the constant. The same reading applies at a D1 REST wrapper's learned SQL
 * parameter — the recall-protocol shape (`q(buildSql, …)` in
 * scripts/verify-stadium-wipe-reads.ts).
 *
 * The first two `describe` blocks are the card's two criteria, by name. The
 * criteria's tables t1/t2 are spelled t_1/t_2: parseSqlTables drops a table
 * name under three characters unless a schema declares it, and the corpus
 * producer parses with no declared-table set.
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

/** The prepare-and-read line each conditional-constant fixture function ends with. */
const PREPARE_S = `  return db.prepare(s).all();`;

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'ternary-sql-fixture',
    version: '1.0.0',
    type: 'module',
    devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
  }),
  'src/store.ts': [
    `export async function pick(db: D1Database, c: boolean) {`,
    `  const s = c ? "SELECT a FROM t_1" : "SELECT a FROM t_2";`,
    PREPARE_S,
    `}`,
    `export async function nested(db: D1Database, n: number) {`,
    `  const s = n > 1 ? ("SELECT a FROM t_4") : n > 0 ? \`SELECT a FROM t_5\` : "SELECT a FROM t_6";`,
    PREPARE_S,
    `}`,
    ``,
  ].join('\n'),
  // A file whose DB access is partly unreadable withholds its lifecycle claims,
  // so the unreadable case sits in its own file.
  'src/mixed.ts': [
    `export async function mixed(db: D1Database, c: boolean, parts: string[]) {`,
    `  const s = c ? "SELECT a FROM t_3" : parts.join(" ");`,
    PREPARE_S,
    `}`,
    ``,
  ].join('\n'),
  // The recall-protocol src/lib/admin-asset-rehost-map.ts shape: a for-of binding
  // named like another function's conditional constant.
  'src/seeded.ts': [
    `import { SEEDS } from "./seeds.js";`,
    `export async function seeded(db: D1Database) {`,
    `  for (const { sql } of SEEDS) await db.prepare(sql).run();`,
    `}`,
    `export async function sibling(db: D1Database, c: boolean) {`,
    `  const sql = c ? "SELECT a FROM t_7" : "SELECT a FROM t_8";`,
    `  return db.prepare(sql).all();`,
    `}`,
    ``,
  ].join('\n'),
  'src/rest.ts': [
    `async function q(sql: string, params: unknown[] = []) {`,
    `  const res = await fetch("https://api.cloudflare.com/client/v4/accounts/x/d1/database/y/query", {`,
    `    method: "POST",`,
    `    body: JSON.stringify({ sql, params }),`,
    `  });`,
    `  return res.json();`,
    `}`,
    `export async function verify(all: boolean, hero: string) {`,
    `  const buildSql = all`,
    `    ? "SELECT id, build_name FROM stadium_builds WHERE is_active=1"`,
    `    : "SELECT id, build_name FROM stadium_builds WHERE is_active=1 AND hero_slug=? LIMIT 6";`,
    `  return q(buildSql, all ? [] : [hero]);`,
    `}`,
    ``,
  ].join('\n'),
};

/** Lines. */
const PICK_PREPARE_LINE = 3; // src/store.ts db.prepare(s) on the literal conditional
const MIXED_PREPARE_LINE = 3; // src/mixed.ts db.prepare(s) with a .join branch
const WRAPPER_CALL_LINE = 12;
const SEEDED_PREPARE_LINE = 3; // src/seeded.ts db.prepare(sql) on a for-of binding // src/rest.ts q(buildSql, …)

let unresolved: { file: string; line: number; identifier: string }[] = [];
let readNeverWritten: string[] = [];

beforeAll(async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ca-ternary-sql-'));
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

describe('Conditional of literal SQL', () => {
  it('no unresolved-query names the prepare call', () => {
    expect(unresolved.filter((d) => d.file === 'src/store.ts')).toEqual([]);
    expect(unresolved.map((d) => `${d.file}:${d.line}`)).not.toContain(`src/store.ts:${PICK_PREPARE_LINE}`);
  });

  it('tables t1 and t2 (t_1, t_2) are both recorded as read', () => {
    expect(readNeverWritten).toEqual(expect.arrayContaining(['t_1', 't_2']));
  });

  it('nested and parenthesized literal branches are each read', () => {
    expect(readNeverWritten).toEqual(expect.arrayContaining(['t_4', 't_5', 't_6']));
  });
});

describe('A same-named conditional constant in a sibling function', () => {
  it('is not read for a for-of binding of that name: db.prepare(sql) there is still reported', () => {
    expect(unresolved.filter((d) => d.file === 'src/seeded.ts')).toEqual([
      { file: 'src/seeded.ts', line: SEEDED_PREPARE_LINE, identifier: 'sql' },
    ]);
  });
});

describe('Conditional with an unreadable branch', () => {
  it('the prepare call is reported as unresolved-query naming s', () => {
    expect(unresolved.filter((d) => d.file === 'src/mixed.ts')).toEqual([
      { file: 'src/mixed.ts', line: MIXED_PREPARE_LINE, identifier: 's' },
    ]);
  });

  // The call stays unresolved (above), but its literal branch is a statement
  // that runs on that branch: t_3 is read. Nothing writes t_3.
  it('its literal branch still reads the table it names', () => {
    expect(readNeverWritten).toContain('t_3');
  });
});

describe('A conditional of literals at a D1 REST wrapper\'s SQL parameter', () => {
  it('q(buildSql, …) is not reported, and both branches are read', () => {
    expect(unresolved.filter((d) => d.file === 'src/rest.ts')).toEqual([]);
    expect(unresolved.map((d) => d.line)).not.toContain(WRAPPER_CALL_LINE);
    expect(readNeverWritten).toContain('stadium_builds');
  });
});
