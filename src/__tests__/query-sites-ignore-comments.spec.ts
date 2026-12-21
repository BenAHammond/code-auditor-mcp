/**
 * A query site is a call or SQL statement in code, never text in a comment.
 * The query-site scan once read raw source, so a function whose comments
 * described SQL (`INSERT INTO …`, `SELECT … FROM …`) or named a `.run()` call
 * was reported as issuing those queries. Each file below makes one real call on
 * a DB handle, so it passes the query rules' DB-context gate.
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

const SIX = Array.from({ length: 6 }, (_, i) => i + 1);

/** Comment lines that name SQL and query calls, seven sites if they counted. */
const SQL_COMMENTS = [
  `  // Each row is written with an eager .run() per row,`,
  `  // as INSERT OR REPLACE INTO rows (id) VALUES (?).`,
  `  // Readers then run SELECT id FROM rows WHERE id = ?`,
  `  // and DELETE FROM rows WHERE id = ? on cleanup.`,
  `  /* UPDATE rows SET seen = 1 WHERE id = ?;`,
  `     SELECT count(*) FROM rows; db.query(sql) and .all() */`,
  `  // .execute(...) and .first() are not called here either.`,
];

const DB_HEADER = [
  `import Database from 'better-sqlite3';`,
  ``,
  `const db = new Database(':memory:');`,
  ``,
];

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'comment-sql-fixture',
    version: '1.0.0',
    type: 'module',
    dependencies: { 'better-sqlite3': '^11.0.0' },
  }),
  // Comments only; the file's one real call is in `count`.
  'src/notes.ts': [
    ...DB_HEADER,
    `/** Describe how rows are stored. */`,
    `export function describeStorage(): string {`,
    ...SQL_COMMENTS,
    `  return 'rows';`,
    `}`,
    ``,
    `/** Count the rows. */`,
    `export function count(): unknown {`,
    `  return db.prepare('SELECT count(*) AS n FROM rows').get();`,
    `}`,
    ``,
  ].join('\n'),
  // Six real round trips under the same comments.
  'src/store.ts': [
    ...DB_HEADER,
    `/** Insert six rows, one statement each. */`,
    `export function insertSix(): void {`,
    ...SQL_COMMENTS,
    ...SIX.map((i) => `  db.prepare('INSERT INTO rows (id) VALUES (${i})').run();`),
    `}`,
    ``,
  ].join('\n'),
};

type Row = { rule: string; file: string; line: number; message: string };
let rows: Row[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const tmp = await mkdtemp(join(tmpdir(), 'ca-comment-sql-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false }).run();
    rows = Object.values(result.analyzerResults)
      .flatMap((r) => r.violations ?? [])
      .map((v: Violation) => ({
        rule: v.rule ?? '',
        file: v.file ? v.file.slice(tmp.length + 1) : '',
        line: v.line ?? 0,
        message: v.message,
      }));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}, 120_000);

describe('comment text not counted', () => {
  it('SQL keywords and query calls written only in comments raise no too-many-queries finding', () => {
    expect(rows.filter((r) => r.file === 'src/notes.ts' && r.rule === 'too-many-queries')).toEqual([]);
  });
});

describe('code still counted', () => {
  it('six db.prepare(...).run() calls under the same comments are reported as six queries', () => {
    const found = rows.filter((r) => r.file === 'src/store.ts' && r.rule === 'too-many-queries');
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('has 6 queries');
  });
});
