/**
 * The adapter's call and member shape primitives answer alike in TypeScript
 * and Go, seen through a real audit: the same loop over a database call,
 * written in each language, gives the same findings. loop-query needs the
 * call's receiver and method (callTarget / memberAccess) to see a database
 * handle. Emptying either language's member table, or answering null from
 * callTarget, fails this test.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** A loop running one query per id, in TypeScript. */
const TS = [
  "import { Pool } from 'pg';",
  '',
  'const pool = new Pool();',
  '',
  '/** Loads each order. */',
  'export async function load(ids: string[]): Promise<void> {',
  '  for (const id of ids) {',
  "    await pool.query('SELECT name FROM orders WHERE id = $1', [id]);",
  '  }',
  '}',
].join('\n');

/** The same loop in Go. */
const GO = [
  'package store',
  '',
  'import (',
  '\t"context"',
  '\t"database/sql"',
  ')',
  '',
  '// Load loads each order.',
  'func Load(ctx context.Context, db *sql.DB, ids []string) error {',
  '\tfor _, id := range ids {',
  '\t\tif _, err := db.QueryContext(ctx, "SELECT name FROM orders WHERE id = $1", id); err != nil {',
  '\t\t\treturn err',
  '\t\t}',
  '\t}',
  '\treturn nil',
  '}',
].join('\n');

/** The loop-query and read-never-written findings for one file, as `rule line detail`. */
async function shapeFindings(name: string, src: string, extra: Record<string, string>): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-shape-parity-'));
  try {
    await writeFile(join(dir, name), src);
    for (const [file, text] of Object.entries(extra)) await writeFile(join(dir, file), text);
    await writeFile(join(dir, '.codeauditor.json'), JSON.stringify({ databaseType: 'postgresql' }));
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    return Object.values(result.analyzerResults ?? {})
      .flatMap((a) => a.violations ?? [])
      .filter((v) => v.rule === 'loop-query' || v.rule === 'cross-domain/read-never-written')
      .map((v) => `${v.rule} ${String(v.message).match(/Table '([^']+)'/)?.[1] ?? 'call'}`)
      .sort();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('shape primitives answer alike in TypeScript and Go', () => {
  it('the same loop over a database call gives the same findings in both languages', async () => {
    const ts = await shapeFindings('load.ts', TS, { 'package.json': JSON.stringify({ dependencies: { pg: '8' } }) });
    const go = await shapeFindings('load.go', GO, { 'go.mod': 'module example.com/app\n\ngo 1.22\n' });
    expect(ts).toEqual(['cross-domain/read-never-written orders', 'loop-query call']);
    expect(go).toEqual(ts);
  });
});
