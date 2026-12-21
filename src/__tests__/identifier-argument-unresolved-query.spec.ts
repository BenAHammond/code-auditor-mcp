/**
 * Card `a-map-lookup-by-identifier-is-not-an-unresolved-query`. An identifier
 * argument is not evidence that a call is a DB call. `seeds.get(file)` /
 * `prov.has(name)` on a receiver not proven to be a DB handle raise no
 * `unresolved-query` diagnostic; `db.prepare(sql)` on a proven handle, whose SQL
 * identifier cannot be resolved, is still reported. Builds on the sibling card
 * `a-string-argument-is-not-sql-unless-it-parses-as-sql`: both go through the
 * one admission seam, `admitsDbCallSite`.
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

/** One file with a proven better-sqlite3 handle (so the file passes the DB
 *  gate) beside Map/Set lookups whose argument is an identifier. */
const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'identifier-arg-fixture', version: '1.0.0', type: 'module', dependencies: { 'better-sqlite3': '^11.0.0' } }),
  'src/store.ts': [
    `import Database from "better-sqlite3";`,
    `const db = new Database(":memory:");`,
    ``,
    `export function run(parts: string[], files: string[], name: string, seeds, prov) {`,
    `  // seeds / prov: un-annotated parameters — nothing proves them DB handles.`,
    `  void 0;`,
    `  for (const file of files) {`,
    `    const seed = seeds.get(file);`,
    `    if (!prov.has(name)) prov.add(name);`,
    `    void seed;`,
    `  }`,
    `  const sql = parts.join(" "); return db.prepare(sql).all();`,
    `}`,
    ``,
  ].join('\n'),
};

/** Line of `seeds.get(file)` / `prov.has(name)` / `db.prepare(sql)`. */
const MAP_GET_LINE = 8;
const SET_HAS_LINE = 9;
const PREPARE_LINE = 12;

let unresolved: { line: number; identifier: string }[] = [];

beforeAll(async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ca-identifier-arg-'));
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

describe('Identifier argument on a non-DB call', () => {
  it('no unresolved-query diagnostic names seeds.get(file) or prov.has(name)', () => {
    const lines = unresolved.map((d) => d.line);
    expect(lines).not.toContain(MAP_GET_LINE);
    expect(lines).not.toContain(SET_HAS_LINE);
  });

  it('a site with no SQL text on an unproven receiver is not admitted', () => {
    expect(admitsDbCallSite({ kind: 'unproven', reason: 'local Map' }, null, null)).toBe(false);
    expect(admitsDbCallSite({ kind: 'not-handle', via: 'declaration-resolution', conclusive: true }, null, null)).toBe(false);
  });
});

describe('Identifier SQL on a DB handle', () => {
  it('db.prepare(sql) on the proven better-sqlite3 handle is still reported unresolved-query', () => {
    expect(unresolved).toEqual([{ line: PREPARE_LINE, identifier: 'sql' }]);
  });

  it('a site with no SQL text on a proven handle is admitted', () => {
    expect(admitsDbCallSite({ kind: 'handle', via: 'declaration-resolution' }, null, null)).toBe(true);
    expect(admitsDbCallSite({ kind: 'handle', via: 'sql-argument' }, null, null)).toBe(true);
  });
});
