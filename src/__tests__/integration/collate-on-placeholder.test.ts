/**
 * Card `a-collate-clause-on-a-placeholder-does-not-parse-under-sqlite`.
 * `WHERE name = ? COLLATE NOCASE` is valid SQLite (and D1), but
 * node-sql-parser 5.4.0's sqlite grammar attaches `COLLATE` only to a column
 * reference, a string literal, an ORDER BY item or a column definition — never
 * to a bound parameter — so the statement was a parse failure (cannot-fire) and
 * its table was never recorded (recall-protocol
 * src/lib/strategist-service/retrieval.ts:201, src/lib/nickname.ts:85,
 * src/pages/api/account/nickname.ts:51/:58).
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
    name: 'collate-placeholder-fixture',
    version: '1.0.0',
    type: 'module',
    devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
  }),
  'src/collate.ts': [
    `export async function f(db: D1Database, x: string) {`,
    `  return await db.prepare("SELECT 1 FROM alpha WHERE name = ? COLLATE NOCASE").bind(x).first();`,
    `}`,
    ``,
  ].join('\n'),
};

let schemaCannotFire: { file: string; line: number }[] = [];
let readNeverWritten: string[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  const tmp = await mkdtemp(join(tmpdir(), 'ca-collate-'));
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

describe('COLLATE on a placeholder', () => {
  it('table alpha is recorded as read', () => {
    expect(readNeverWritten).toContain('alpha');
  });

  it('no cannot-fire names the statement', () => {
    expect(schemaCannotFire.filter((d) => d.file === 'src/collate.ts')).toEqual([]);
  });
});
