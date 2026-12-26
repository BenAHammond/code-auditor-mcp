/**
 * Card `an-fts5-match-operator-does-not-parse-under-sqlite`.
 * `WHERE docs_fts MATCH ?` is valid SQLite FTS5 (and D1), but node-sql-parser
 * 5.4.0's sqlite grammar has no `MATCH` binary operator, so the statement was a
 * parse failure (cannot-fire) and its table was never recorded (recall-protocol
 * src/lib/strategist-service/retrieval.ts:201).
 *
 * The `describe` block is the card's criterion, by name.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';
import { createAuditRunner } from '../../auditRunner.js';

const FILES: Record<string, string> = {
  // A D1 binding names the dialect (SQLite), so a cannot-fire here can only be the statement's own parse.
  'wrangler.toml': 'name = "w"\n\n[[d1_databases]]\nbinding = "DB"\ndatabase_name = "db"\ndatabase_id = "x"\n',
  'package.json': JSON.stringify({
    name: 'fts5-match-fixture',
    version: '1.0.0',
    type: 'module',
    devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
  }),
  'src/search.ts': [
    `export async function f(db: D1Database, q: string) {`,
    `  return await db.prepare("SELECT f.id FROM docs_fts f WHERE docs_fts MATCH ?").bind(q).all();`,
    `}`,
    ``,
  ].join('\n'),
};

let schemaCannotFire: { file: string; line: number }[] = [];
let readNeverWritten: string[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const tmp = await mkdtemp(join(tmpdir(), 'ca-fts5-match-'));
  try {
    for (const [rel, content] of Object.entries(FILES)) {
      await mkdir(join(tmp, rel, '..'), { recursive: true });
      await writeFile(join(tmp, rel), content);
    }
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false } as any).run();
    schemaCannotFire = (((result.metadata as any)?.diagnostics ?? []) as any[])
      .filter((d) => d.kind === 'cannot-fire' && typeof d.file === 'string')
      .map((d) => ({ file: (d.file as string).slice(tmp.length + 1), line: d.line as number }));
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

describe('FTS5 MATCH on a placeholder', () => {
  it('table docs_fts is recorded as read', () => {
    expect(readNeverWritten).toContain('docs_fts');
  });

  it('no cannot-fire names the statement', () => {
    expect(schemaCannotFire.filter((d) => d.file === 'src/search.ts')).toEqual([]);
  });
});
