/**
 * A query site is a call in code, never call-shaped text inside a string
 * (`'t.query("a")'` in a fixture holding another language's source). SQL in a
 * string passed to a call is still evidence of that call. Each file makes one
 * real call on a DB handle, so it passes the query rules' DB-context gate.
 *
 * The `describe` blocks are the card's criteria, by name.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { createAuditRunner } from '../auditRunner.js';
import type { Violation } from '../types.js';

const SIX = ['a', 'b', 'c', 'd', 'e', 'f'];

const DB_HEADER = [`import Database from 'better-sqlite3';`, ``, `const db = new Database(':memory:');`, ``];

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'string-call-fixture', version: '1.0.0', type: 'module', dependencies: { 'better-sqlite3': '^11.0.0' } }),
  // Call-shaped text only inside strings; the file's one real call is in `count`.
  'src/fixture.ts': [
    ...DB_HEADER,
    `/** Go source for a parser test. */`,
    `export function goSource(): string[] {`,
    `  const go = [${SIX.map((x) => `'t.query("${x}")'`).join(', ')}];`,
    `  const more = \`${SIX.map((x) => `t.run("${x}")`).join('; ')}\`;`,
    `  return [...go, more];`,
    `}`,
    ``,
    `/** Count the rows. */`,
    `export function count(): unknown {`,
    `  return db.prepare('SELECT count(*) AS n FROM rows').get();`,
    `}`,
    ``,
  ].join('\n'),
  // Six real round trips.
  'src/store.ts': [
    ...DB_HEADER,
    `/** Read six things, one statement each. */`,
    `export function readSix(): void {`,
    ...SIX.map((x) => `  db.prepare('SELECT * FROM rows WHERE id = ?').all('${x}');`),
    `}`,
    ``,
  ].join('\n'),
};

type Row = { rule: string; file: string; message: string };
let rows: Row[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const tmp = await mkdtemp(join(tmpdir(), 'ca-string-call-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false }).run();
    rows = Object.values(result.analyzerResults)
      .flatMap((r) => r.violations ?? [])
      .map((v: Violation) => ({ rule: v.rule ?? '', file: v.file ? v.file.slice(tmp.length + 1) : '', message: v.message }));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

describe('call text in a string not counted', () => {
  it('query calls written only inside strings raise no too-many-queries finding', () => {
    expect(rows.filter((r) => r.file === 'src/fixture.ts' && r.rule === 'too-many-queries')).toEqual([]);
  });
});

describe('real calls still counted', () => {
  it('six db.prepare(...).all() calls are reported as six queries', () => {
    const found = rows.filter((r) => r.file === 'src/store.ts' && r.rule === 'too-many-queries');
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('has 6 queries');
  });
});
