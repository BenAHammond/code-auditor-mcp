/**
 * Card `a-wrappers-sql-parameter-is-checked-at-its-call-sites`. A DB wrapper that
 * sends one of its parameters as the `sql` of a D1 REST request (`fetch(…
 * /d1/database/…, { body: JSON.stringify({ sql }) })`) has that parameter
 * position learned, and carried to importers. A bare call to it is checked at
 * that argument only: SQL the auditor cannot read there is reported as
 * unresolved-query naming the argument — not the handle — while a literal or a
 * same-module constant there is parsed. A wrapper whose parameters reach no SQL
 * sink (`rowsUnder(ctx.db, probe)`) keeps its arguments silent.
 *
 * The two `describe` blocks are the card's two criteria, by name; the shapes
 * mirror mcp-task-board's e2e/src/d1.ts, e2e/src/cleanup.ts and
 * e2e/src/flows/cleanup.ts.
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
  'package.json': JSON.stringify({ name: 'wrapper-sql-param-fixture', version: '1.0.0', type: 'module' }),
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
  'src/cleanup.ts': [
    `import { boardQuery, type BoardDb } from "./d1.js";`,
    `export async function dangling(db: BoardDb, tables: string[]) {`,
    `  const rows = await boardQuery(`,
    `    db,`,
    `    tables.map((t) => \`SELECT project FROM \${t}\`).join(" UNION "),`,
    `  );`,
    `  return rows;`,
    `}`,
    `const COUNT = "SELECT count(*) AS n FROM tasks";`,
    `export async function counted(db: BoardDb) {`,
    `  return boardQuery(db, COUNT);`,
    `}`,
    `export async function named(db: BoardDb, project: string) {`,
    `  return boardQuery(db, "SELECT name FROM projects WHERE name = ?", [project]);`,
    `}`,
    ``,
  ].join('\n'),
  'src/flows.ts': [
    `import { boardQuery, type BoardDb } from "./d1.js";`,
    `async function rowsUnder(db: BoardDb, probe: string) {`,
    `  return boardQuery(db, "SELECT name FROM probes WHERE project = ?", [probe]);`,
    `}`,
    `export async function flow(ctx: { db: BoardDb }, probe: string) {`,
    `  return rowsUnder(ctx.db, probe);`,
    `}`,
    ``,
  ].join('\n'),
};

/** Lines. */
const COMPUTED_CALL_LINE = 3; // src/cleanup.ts `boardQuery(` … `.join(" UNION ")`
const ROWS_UNDER_LINE = 6; // src/flows.ts `rowsUnder(ctx.db, probe)`

let unresolved: { file: string; line: number; identifier: string }[] = [];
let tables: string[] = [];

beforeAll(async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ca-wrapper-sql-param-'));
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
    tables = [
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

describe('Unreadable SQL into a D1 REST wrapper', () => {
  it('one unresolved-query names the computed call, naming its SQL argument (the second), not db', () => {
    const atCall = unresolved.filter((d) => d.file === 'src/cleanup.ts' && d.line === COMPUTED_CALL_LINE);
    expect(atCall).toHaveLength(1);
    expect(atCall[0].identifier).toBe('tables.map((t) => `SELECT project FROM ${t}`).join(" UNION ")');
    expect(unresolved.map((d) => d.identifier)).not.toContain('db');
  });

  it('a literal and a same-module constant at the SQL position are parsed, not reported', () => {
    expect(unresolved).toEqual([{ file: 'src/cleanup.ts', line: COMPUTED_CALL_LINE, identifier: expect.any(String) }]);
    expect(tables).toEqual(["probes", "projects", "tasks"]);
  });
});

describe('Handle and value arguments', () => {
  it('no unresolved-query names rowsUnder(ctx.db, probe) — rowsUnder sends no parameter as SQL', () => {
    expect(unresolved.filter((d) => d.file === 'src/flows.ts')).toEqual([]);
    expect(unresolved.map((d) => d.line)).not.toContain(ROWS_UNDER_LINE);
  });
});
