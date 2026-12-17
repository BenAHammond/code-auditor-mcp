/**
 * Card `ts-sql-text-handed-to-a-parser-counts-as-a-query`. SQL text handed to a
 * function that sends no statement (a parser, a normalizer) is not a query: it
 * raises no too-many-queries or loop-query finding and names no table. A
 * function that really makes six round trips on a DB handle is still reported.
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

const SIX = Array.from({ length: 6 }, (_, i) => i + 1);

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'sql-text-fixture',
    version: '1.0.0',
    type: 'module',
    dependencies: { 'better-sqlite3': '^11.0.0' },
    devDependencies: { vitest: '^3.0.0' },
  }),
  // A pure string function: it sends nothing anywhere.
  'src/normalize.ts': [
    `/** Collapse whitespace in a SQL string. */`,
    `export function normalize(text: string): string {`,
    `  return text.replace(/\\s+/g, ' ').trim();`,
    `}`,
    ``,
  ].join('\n'),
  // Six calls handing SQL text to normalize and comparing the result to SQL
  // text, then the same in a loop: the shape of a parser's own tests.
  'src/parser.ts': [
    `import { expect } from 'vitest';`,
    `import { normalize } from './normalize.js';`,
    ``,
    `export function check(): void {`,
    ...SIX.map((i) => `  expect(normalize('SELECT * FROM "t?${i}" WHERE id = ${i}')).toBe('SELECT * FROM "t?${i}" WHERE id = ${i}');`),
    `}`,
    ``,
    `export function checkAll(cases: string[]): void {`,
    `  for (const text of cases) {`,
    `    expect(normalize(text), text).toBe('SELECT name FROM users WHERE id = 1');`,
    `  }`,
    `}`,
    ``,
  ].join('\n'),
  // Six real round trips on a better-sqlite3 handle.
  'src/store.ts': [
    `import Database from 'better-sqlite3';`,
    ``,
    `const db = new Database(':memory:');`,
    ``,
    `export function load(): unknown[] {`,
    ...SIX.map((i) => `  const r${i} = db.prepare('SELECT * FROM t${i} WHERE id = ?').all(${i});`),
    `  return [${SIX.map((i) => `r${i}`).join(', ')}];`,
    `}`,
    ``,
  ].join('\n'),
  // The card's own shape: bare calls handing SQL to an in-repo parser.
  'src/tables.ts': [
    `import { normalize } from './normalize.js';`,
    ``,
    `export function tables(): string[] {`,
    ...SIX.map((i) => `  const n${i} = normalize('SELECT * FROM t${i} WHERE id = ${i}').trim();`),
    `  return [${SIX.map((i) => `n${i}`).join(', ')}];`,
    `}`,
    ``,
  ].join('\n'),
  // An in-repo wrapper that does run the SQL it is handed.
  'src/run.ts': [
    `import Database from 'better-sqlite3';`,
    ``,
    `const db = new Database(':memory:');`,
    ``,
    `/** Run one statement. */`,
    `export function run(sql: string): unknown[] {`,
    `  return db.prepare(sql).all();`,
    `}`,
    ``,
  ].join('\n'),
  'src/report.ts': [
    `import { run } from './run.js';`,
    ``,
    `export function report(): unknown[] {`,
    ...SIX.map((i) => `  const r${i} = run('SELECT * FROM t${i} WHERE id = ${i}');`),
    `  return [${SIX.map((i) => `r${i}`).join(', ')}];`,
    `}`,
    ``,
  ].join('\n'),
};

type Row = { rule: string; file: string; line: number; message: string };
let rows: Row[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const tmp = await mkdtemp(join(tmpdir(), 'ca-sql-text-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false } as any).run();
    rows = Object.values((result as any).analyzerResults ?? {})
      .flatMap((r: any) => r.violations ?? [])
      .map((v: any) => ({
        rule: v.rule,
        file: typeof v.file === 'string' ? v.file.slice(tmp.length + 1) : v.file,
        line: v.line,
        message: v.message,
      }));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

const QUERY_RULES = ['too-many-queries', 'loop-query', 'table-naming-convention'];

describe('parser input is not a query', () => {
  it('six expect(normalize(SQL)).toBe(SQL) calls raise no too-many-queries, loop-query or table-naming finding', () => {
    expect(rows.filter((r) => r.file === 'src/parser.ts' && QUERY_RULES.includes(r.rule))).toEqual([]);
  });
});

describe('real round trips still counted', () => {
  it('six db.prepare(...).all() calls raise one too-many-queries finding', () => {
    const found = rows.filter((r) => r.file === 'src/store.ts' && r.rule === 'too-many-queries');
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('6 queries');
  });
});

describe('SQL handed to an in-repo function', () => {
  it('six normalize(SQL).trim() calls raise no too-many-queries or table-naming finding', () => {
    expect(rows.filter((r) => r.file === 'src/tables.ts' && QUERY_RULES.includes(r.rule))).toEqual([]);
  });

  it('six calls of an in-repo wrapper that runs the SQL raise one too-many-queries finding', () => {
    expect(rows.filter((r) => r.file === 'src/report.ts' && r.rule === 'too-many-queries')).toHaveLength(1);
  });
});
