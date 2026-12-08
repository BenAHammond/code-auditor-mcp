/**
 * Card `sql-forwarded-through-a-wrapper-parameter-is-reported-at-the-caller`. A
 * function that passes its own parameter into a DB wrapper's learned SQL argument
 * (`refused(ctx, sql)` → `boardQuery(ctx.db, sql)`) is itself a wrapper with that
 * SQL parameter. The SQL is checked where the outer function is called — the
 * forwarding call is a pass-through, not reported — and the positions travel
 * across an import like any wrapper's. A parameter the call cannot forward (one
 * of an anonymous callback) is still reported where it is used.
 *
 * The `describe` block is the card's criterion, by name; the shapes mirror
 * mcp-task-board's e2e/src/d1.ts and e2e/src/flows/harnessAbsence.ts.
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

/** The import line every fixture file that calls boardQuery opens with. */
const IMPORT_BOARD_QUERY = 'import { boardQuery, type BoardDb } from "./d1.js";';

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'sql-forwarded-fixture', version: '1.0.0', type: 'module' }),
  'src/d1.ts': [
    `export interface BoardDb { localExplorer: string; databaseId: string }`,
    `export async function boardQuery(db: BoardDb, sql: string, params: string[] = []): Promise<unknown[]> {`,
    `  const res = await fetch(\`\${db.localExplorer}/d1/database/\${db.databaseId}/raw\`, {`,
    `    method: "POST",`,
    `    body: JSON.stringify(params.length > 0 ? { sql, params } : { sql }),`,
    `  });`,
    `  return ((await res.json()) as { result: unknown[] }).result;`,
    `}`,
    ``,
  ].join('\n'),
  'src/harnessAbsence.ts': [
    IMPORT_BOARD_QUERY,
    `export async function refused(ctx: { db: BoardDb }, sql: string) {`,
    `  try {`,
    `    return { rows: await boardQuery(ctx.db, sql) };`,
    `  } catch (error) {`,
    `    return { error };`,
    `  }`,
    `}`,
    `export async function flow(ctx: { db: BoardDb }) {`,
    `  await refused(ctx, "SELECT missing_column FROM a_table_that_does_not_exist");`,
    `  await refused(ctx, Array.from({ length: 6 }, (_, i) => \`SELECT \${i} AS x\`).join(" UNION "));`,
    `}`,
    `export function steps(ctx: { db: BoardDb }) {`,
    `  return [async (sql2: string) => boardQuery(ctx.db, sql2)];`,
    `}`,
    ``,
  ].join('\n'),
  'src/other.ts': [
    `import { refused } from "./harnessAbsence.js";`,
    `import type { BoardDb } from "./d1.js";`,
    `export async function again(ctx: { db: BoardDb }, parts: string[]) {`,
    `  return refused(ctx, parts.join(" UNION "));`,
    `}`,
    ``,
  ].join('\n'),
  // A D1 stub: `prepare(sql)` hands its SQL to a closure. The SQL is the stub's
  // callers' (`stub.prepare("…")`), so the closure's forwarding call is a pass-through.
  'src/stub.ts': [
    IMPORT_BOARD_QUERY,
    `export function stubDb(db: BoardDb) {`,
    `  return {`,
    `    prepare(sql: string) {`,
    `      return { all: async () => boardQuery(db, sql) };`,
    `    },`,
    `  };`,
    `}`,
    ``,
  ].join('\n'),
  // A forwarded position learned only on a later cross-file pass, by a wrapper that
  // was already one (its own D1 REST fetch sends `other`): the grown position set
  // must still reach the file that calls it.
  'src/b-outer.ts': [
    `import { mid } from "./c-mid.js";`,
    `import type { BoardDb } from "./d1.js";`,
    `async function outer(ctx: { db: BoardDb }, s: string) {`,
    `  return mid(ctx, s, "SELECT 1");`,
    `}`,
    `export async function run(ctx: { db: BoardDb }, xs: string[]) {`,
    `  return outer(ctx, xs.join(" UNION "));`,
    `}`,
    ``,
  ].join('\n'),
  'src/c-mid.ts': [
    IMPORT_BOARD_QUERY,
    `export async function mid(ctx: { db: BoardDb }, s: string, other: string) {`,
    `  await fetch(\`\${ctx.db.localExplorer}/d1/database/x/raw\`, { method: "POST", body: JSON.stringify({ sql: other }) });`,
    `  return boardQuery(ctx.db, s);`,
    `}`,
    ``,
  ].join('\n'),
};

/** Lines in src/harnessAbsence.ts. */
const FORWARDING_LINE = 4; // boardQuery(ctx.db, sql) — sql is refused's own parameter
const LITERAL_CALLER_LINE = 10;
const COMPUTED_CALLER_LINE = 11;
const ANONYMOUS_FORWARD_LINE = 14; // async (sql2) => boardQuery(ctx.db, sql2)

let unresolved: { file: string; line: number; identifier: string }[] = [];
let lifecycle: string[] = [];

beforeAll(async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ca-sql-forwarded-'));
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
    lifecycle = violations
      .filter((v: any) => typeof v.rule === 'string' && /read-never-written/.test(v.rule))
      .map((v: any) => String(v.message).match(/Table '([^']+)'/)?.[1] ?? '')
      .sort();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

describe('Forwarded SQL parameter', () => {
  it('the caller supplying unreadable SQL is reported, naming its second argument', () => {
    expect(unresolved.filter((d) => d.file === 'src/harnessAbsence.ts' && d.line === COMPUTED_CALLER_LINE)).toEqual([
      { file: 'src/harnessAbsence.ts', line: COMPUTED_CALLER_LINE, identifier: 'Array.from({ length: 6 }, (_, i) => `SELECT ${i} AS x`).join(" UNION ")' },
    ]);
  });

  it('the forwarding call boardQuery(ctx.db, sql) is not reported', () => {
    expect(unresolved.map((d) => `${d.file}:${d.line}`)).not.toContain(`src/harnessAbsence.ts:${FORWARDING_LINE}`);
  });

  it('a literal supplied to the outer wrapper is parsed as SQL', () => {
    expect(unresolved.map((d) => d.line)).not.toContain(LITERAL_CALLER_LINE);
    expect(lifecycle).toContain('a_table_that_does_not_exist');
  });

  it('the learned position travels across an import of the outer wrapper', () => {
    expect(unresolved.filter((d) => d.file === 'src/other.ts')).toEqual([
      { file: 'src/other.ts', line: 4, identifier: 'parts.join(" UNION ")' },
    ]);
  });

  it('a position a wrapper learns on a later cross-file pass still reaches its callers', () => {
    expect(unresolved.filter((d) => d.file === 'src/b-outer.ts' || d.file === 'src/c-mid.ts')).toEqual([
      { file: 'src/b-outer.ts', line: 7, identifier: 'xs.join(" UNION ")' },
    ]);
  });

  it('a parameter of a named function seen through a closure is a pass-through', () => {
    expect(unresolved.filter((d) => d.file === 'src/stub.ts')).toEqual([]);
  });

  it('a parameter of an anonymous callback cannot be forwarded, so it is reported where it is used', () => {
    expect(unresolved.filter((d) => d.file === 'src/harnessAbsence.ts' && d.line === ANONYMOUS_FORWARD_LINE)).toEqual([
      { file: 'src/harnessAbsence.ts', line: ANONYMOUS_FORWARD_LINE, identifier: 'sql2' },
    ]);
  });
});
