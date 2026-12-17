/**
 * sql-injection-risk (TypeScript): a validator call vouches for exactly the
 * fields its body checks. The Go side of the same rows is
 * `test-fixtures/go/parity/data/load_plan.go`.
 *
 * - `validateLoadTable(t)` throws unless `t.schema` is one of two literals and
 *   `t.name` / `t.key` pass an identifier-only test: splicing those is quiet.
 * - It does not check `t.note`: splicing that still fires.
 * - `checkNothing(t)` is named like a guard but checks nothing: still fires.
 *
 * Integration suite — loads tree-sitter WASM; run with `npm run test:integration`.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, writeFile } from 'fs/promises';
import { rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

const SOURCE = `import { Pool } from 'pg';

const UPPER = /^[A-Z][A-Z0-9_]*$/;

interface LoadTable { schema: string; name: string; key: string; note: string }

function safeIdent(s: string): boolean { return s !== '' && UPPER.test(s); }

export function validateLoadTable(t: LoadTable): void {
  if ((t.schema !== 'MAIN' && t.schema !== 'STAGE') || !safeIdent(t.name) || !safeIdent(t.key)) {
    throw new Error('unsafe table');
  }
}

export function checkNothing(t: LoadTable): void { console.log(t.name); }

export async function purge(pool: Pool, t: LoadTable): Promise<void> {
  validateLoadTable(t);
  await pool.query(\`DELETE FROM \${t.schema}.\${t.name} WHERE \${t.key} > 0\`); // quiet
}

export async function noted(pool: Pool, t: LoadTable): Promise<void> {
  validateLoadTable(t);
  await pool.query(\`DELETE FROM items WHERE note = '\${t.note}'\`); // fires
}

export async function unchecked(pool: Pool, t: LoadTable): Promise<void> {
  checkNothing(t);
  await pool.query(\`DELETE FROM \${t.name}\`); // fires
}
`;

const lineOf = (marker: string): number => SOURCE.split('\n').findIndex((l) => l.includes(marker)) + 1;

describe('TS sql-injection-risk: validator calls vouch per field', () => {
  let dir: string;
  let lines: number[];

  beforeAll(async () => {
    initializeLanguages();
    await initParsers();
    dir = await mkdtemp(join(tmpdir(), 'ca-ts-validated-'));
    await writeFile(join(dir, 'load.ts'), SOURCE, 'utf-8');
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    lines = (result.analyzerResults['data-access']?.violations ?? [])
      .filter((v) => v.rule === 'sql-injection-risk')
      .map((v) => v.line);
  });

  afterAll(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('is quiet on fields the validator checks', () => {
    expect(lines).not.toContain(lineOf('DELETE FROM ${t.schema}'));
  });

  it('fires on a field the validator does not check', () => {
    expect(lines).toContain(lineOf("note = '"));
  });

  it('fires when the guard-named call checks nothing', () => {
    expect(lines).toContain(lineOf('checkNothing(t);') + 1);
  });
});
