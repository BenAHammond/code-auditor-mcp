/**
 * Card `a-batch-of-prepared-statements-is-not-an-unresolved-query`. An identifier
 * passed to `db.batch(ups)` whose initializer builds statements on the same
 * handle (`xs.map((x) => db.prepare("<SQL>").bind(…))`) holds statements, not
 * SQL: each statement's SQL is seen at its own prepare call. Decided by the
 * initializer's shape — a call whose callback returns a call chain on the same
 * handle root holding its own SQL argument — not by a method-name list. When the
 * statements' SQL cannot be read, the prepare call is still reported, naming it.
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

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'batch-statements-fixture',
    version: '1.0.0',
    type: 'module',
    devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
  }),
  'src/store.ts': [
    `export async function settle(db: D1Database, xs: { a: number; b: string }[]) {`,
    `  const ups = xs.map((x) => db.prepare("UPDATE t SET a = ? WHERE b = ?").bind(x.a, x.b));`,
    `  await db.batch(ups);`,
    `  const reads = xs.map((x) => {`,
    `    return db.prepare("SELECT a FROM t WHERE b = ?").bind(x.b);`,
    `  });`,
    `  return db.batch(reads);`,
    `}`,
    `export async function replay(db: D1Database, xs: string[], sql: string) {`,
    `  const ups = xs.map((x) => db.prepare(sql).bind(x));`,
    `  await db.batch(ups);`,
    `}`,
    ``,
  ].join('\n'),
};

/** Lines in src/store.ts. */
const LITERAL_BATCH_LINE = 3;
const BLOCK_BODY_BATCH_LINE = 7;
const UNRESOLVED_PREPARE_LINE = 10;
const UNRESOLVED_BATCH_LINE = 11;

let unresolved: { line: number; identifier: string }[] = [];

beforeAll(async () => {
  const tmp = await mkdtemp(join(tmpdir(), 'ca-batch-statements-'));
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
      .sort((a, b) => a.line - b.line || a.identifier.localeCompare(b.identifier));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

describe('Batch of literal-SQL statements', () => {
  it('no unresolved-query names db.batch(ups) where ups maps to db.prepare("<SQL>").bind(…)', () => {
    expect(unresolved.map((d) => d.line)).not.toContain(LITERAL_BATCH_LINE);
  });

  it('a callback with a block body returning the statement is the same shape', () => {
    expect(unresolved.map((d) => d.line)).not.toContain(BLOCK_BODY_BATCH_LINE);
  });
});

describe('Batch of unresolvable-SQL statements', () => {
  it('the prepare call is reported naming sql; the batch call is not a second position', () => {
    expect(unresolved).toEqual([{ line: UNRESOLVED_PREPARE_LINE, identifier: 'sql' }]);
    expect(unresolved.map((d) => d.line)).not.toContain(UNRESOLVED_BATCH_LINE);
  });
});
