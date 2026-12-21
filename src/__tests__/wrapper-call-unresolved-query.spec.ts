/**
 * Card `a-wrapper-calls-non-sql-argument-is-not-an-unresolved-query`. A bare call
 * to a DB-wrapper function (`rowsUnder(db, probe)`) has no receiver: its callee
 * is provenanced only because its body does DB work. Which of its parameters
 * carries SQL is not tracked, so an identifier argument to it is not shown to be
 * SQL, and the call raises no `unresolved-query`. The wrapper's own DB call is
 * analyzed where it is written. `db.prepare(sql)` on a proven handle, with an
 * unresolvable `sql`, is still reported.
 *
 * The two `describe` blocks are the card's two criteria, by name.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { createAuditRunner } from '../auditRunner.js';
import { admitsDbCallSite } from '../languages/provenance/handleIdentification.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'wrapper-call-fixture', version: '1.0.0', type: 'module', dependencies: { 'better-sqlite3': '^11.0.0' } }),
  'src/store.ts': [
    `import Database from "better-sqlite3";`,
    `const db = new Database(":memory:");`,
    `function rowsUnder(handle: unknown, project: string): number {`,
    `  const rows = db.prepare("SELECT project FROM tasks").all() as { project: string }[];`,
    `  return rows.filter((r) => r.project === project).length + (handle ? 0 : 0);`,
    `}`,
    `export function flow(probe: string) {`,
    `  return rowsUnder(db, probe);`,
    `}`,
    `export function flowByValue(probe: string) {`,
    `  return rowsUnder(probe, probe);`,
    `}`,
    `export function raw(parts: string[]) {`,
    `  const sql = parts.join(" "); return db.prepare(sql).all();`,
    `}`,
    ``,
  ].join('\n'),
};

/** Lines in src/store.ts. */
const WRAPPER_HANDLE_ARG_LINE = 8;
const WRAPPER_VALUE_ARG_LINE = 11;
const PREPARE_LINE = 14;

let unresolved: { line: number; identifier: string }[] = [];

beforeAll(async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ca-wrapper-call-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false } as any).run();
    const diagnostics = ((result.metadata as any)?.diagnostics ?? []) as any[];
    unresolved = diagnostics
      .filter((d) => d.kind === 'unresolved-query' && typeof d.file === 'string' && d.file.endsWith('src/store.ts'))
      .map((d) => ({ line: d.line as number, identifier: d.details?.identifier as string }))
      .sort((a, b) => a.line - b.line);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

describe('Non-SQL argument to a wrapper', () => {
  it('no unresolved-query names rowsUnder(db, probe) or rowsUnder(probe, probe)', () => {
    const lines = unresolved.map((d) => d.line);
    expect(lines).not.toContain(WRAPPER_HANDLE_ARG_LINE);
    expect(lines).not.toContain(WRAPPER_VALUE_ARG_LINE);
  });

  it('a bare call with no SQL text is not admitted, even when its callee is proven', () => {
    expect(admitsDbCallSite({ kind: 'handle', via: 'declaration-resolution' }, null, null, true)).toBe(false);
  });

  it('a bare call whose argument is SQL evidence is still admitted and parsed', () => {
    expect(admitsDbCallSite({ kind: 'handle', via: 'declaration-resolution' }, 'SELECT name FROM tasks', null, true)).toBe(true);
  });
});

describe('Direct handle call unchanged', () => {
  it('db.prepare(sql) on the proven better-sqlite3 handle is still reported unresolved-query', () => {
    expect(unresolved).toEqual([{ line: PREPARE_LINE, identifier: 'sql' }]);
  });

  it('a member call with no SQL text on a proven handle is admitted', () => {
    expect(admitsDbCallSite({ kind: 'handle', via: 'declaration-resolution' }, null, null, false)).toBe(true);
  });
});
