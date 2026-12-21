/**
 * Card `a-db-wrappers-result-is-not-a-db-handle`. A DB wrapper is a function
 * whose body does DB work; a call to it yields the rows that work produced, not
 * a handle. Propagation credited the variable bound to a wrapper call's result
 * (`const queued = await boardQuery(…)`) as DB-provenanced, and names derived
 * from it (`scanned = tables.filter(…)`) with it, so `queued.slice(before)` was
 * read as a DB call whose SQL is the identifier `before`. A wrapper's result is
 * now a handle only when a `return` hands back a DB construction
 * (`return drizzle(env.DB)`); an imported wrapper carries that verdict across
 * the import.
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
import { returnsDbConstruction, type TsExpressionDescriptor } from '../languages/provenance/tsExpressionDescriptor.js';
import type { ProvenanceEvidence } from '../languages/provenance/provenance.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'wrapper-result-fixture',
    version: '1.0.0',
    type: 'module',
    dependencies: { 'drizzle-orm': '^0.30.0' },
    devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
  }),
  // An imported wrapper: its body does DB work (a D1 REST query) and returns rows.
  'src/d1.ts': [
    `export interface BoardDb { accountId: string; databaseId: string }`,
    `export async function boardQuery(db: BoardDb, sql: string, params: Array<string | number> = []): Promise<Array<Record<string, unknown>>> {`,
    `  const res = await fetch(\`https://api.cloudflare.com/client/v4/accounts/\${db.accountId}/d1/database/\${db.databaseId}/query\`, {`,
    `    method: "POST",`,
    `    body: JSON.stringify({ sql, params }),`,
    `  });`,
    `  const body = (await res.json()) as { result: Array<{ results: Array<Record<string, unknown>> }> };`,
    `  return body.result[0].results;`,
    `}`,
    ``,
  ].join('\n'),
  'src/flow.ts': [
    `import { boardQuery, type BoardDb } from "./d1.js";`,
    `export async function queuedSince(db: BoardDb, project: string) {`,
    `  const before = (await boardQuery(db, "SELECT target FROM notifications WHERE project = ?", [project])).length;`,
    `  const queued = await boardQuery(db, "SELECT target, body FROM notifications WHERE project = ?", [project]);`,
    `  return queued.slice(before);`,
    `}`,
    `async function tableNames(db: BoardDb): Promise<string[]> {`,
    `  return (await boardQuery(db, "SELECT name FROM sqlite_master")).map((r) => String(r.name));`,
    `}`,
    `export async function chunks(db: BoardDb, size: number) {`,
    `  const tables = await tableNames(db);`,
    `  const scanned = tables.filter((t) => t !== "projects");`,
    `  for (let i = 0; i < scanned.length; i += size) scanned.slice(i, i + size);`,
    `}`,
    ``,
  ].join('\n'),
  // A handle-returning factory: its result is a handle.
  'src/factory.ts': [
    `import { drizzle } from "drizzle-orm/d1";`,
    `export function getDb(env: { DB: D1Database }) {`,
    `  return drizzle(env.DB);`,
    `}`,
    `export function raw(env: { DB: D1Database }, parts: string[]) {`,
    `  const db = getDb(env);`,
    `  const sql = parts.join(" "); return db.prepare(sql);`,
    `}`,
    ``,
  ].join('\n'),
  'src/useFactory.ts': [
    `import { getDb } from "./factory.js";`,
    `export function rawElsewhere(env: { DB: D1Database }, parts: string[]) {`,
    `  const db = getDb(env);`,
    `  const query = parts.join(" "); return db.prepare(query);`,
    `}`,
    ``,
  ].join('\n'),
};

let unresolved: { file: string; line: number; identifier: string }[] = [];

beforeAll(async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ca-wrapper-result-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false } as any).run();
    const diagnostics = ((result.metadata as any)?.diagnostics ?? []) as any[];
    unresolved = diagnostics
      .filter((d) => d.kind === 'unresolved-query' && typeof d.file === 'string')
      .map((d) => ({ file: (d.file as string).split('/src/').pop()!, line: d.line as number, identifier: d.details?.identifier as string }))
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

describe('Wrapper result array', () => {
  it('no unresolved-query names queued.slice(before), where queued is an imported wrapper\'s rows', () => {
    expect(unresolved.filter((d) => d.file === 'flow.ts' && d.line === 5)).toEqual([]);
  });

  it('nor an array derived from a wrapper\'s result (scanned = tables.filter(…); scanned.slice(i, …))', () => {
    expect(unresolved.filter((d) => d.file === 'flow.ts')).toEqual([]);
  });

  it('a wrapper whose returns are a method result is not shown to return a handle', () => {
    const prov = new Map<string, ProvenanceEvidence>([['db', { identifier: 'db', reason: 'package', source: 'x', chain: [] }]]);
    const rows: TsExpressionDescriptor = {
      kind: 'await',
      operand: { kind: 'call', callee: { kind: 'member', receiver: { kind: 'identifier', name: 'db' }, property: 'all', text: 'db.all' }, args: [] },
    };
    expect(returnsDbConstruction([rows], prov)).toBe(false);
  });
});

describe('Handle-returning factory unchanged', () => {
  it('const db = getDb(env) with getDb returning drizzle(env.DB): db.prepare(sql) is still reported, in the file and across an import', () => {
    expect(unresolved.filter((d) => d.file === 'factory.ts' || d.file === 'useFactory.ts')).toEqual([
      { file: 'factory.ts', line: 7, identifier: 'sql' },
      { file: 'useFactory.ts', line: 4, identifier: 'query' },
    ]);
  });

  it('a return of a provenanced call is a DB construction', () => {
    const prov = new Map<string, ProvenanceEvidence>([['drizzle', { identifier: 'drizzle', reason: 'package', source: 'x', chain: [] }]]);
    const made: TsExpressionDescriptor = { kind: 'call', callee: { kind: 'identifier', name: 'drizzle' }, args: [] };
    expect(returnsDbConstruction([made], prov)).toBe(true);
  });
});
