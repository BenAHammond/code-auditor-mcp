/**
 * Spec 55 R3, superseded — there is no rule-level test-file exclusion.
 *
 * `loop-query`, `unfiltered-query`, and `too-many-queries` once skipped test
 * files through a compiled-in path list (`isTestOrSpecPath`, switched by
 * `skipTestFiles`). Per the "exclusion only via config" ruling, test files are
 * decided by `excludePaths` alone, at discovery (its defaults carry the test
 * runners' globs). A file that reaches these rules is read like any other,
 * whatever its name — the end-to-end configuration decision is pinned in
 * `integration/config-only-test-exclusion.test.ts`.
 *
 * These tests run the real `UniversalDataAccessAnalyzer` via `analyzeAST`
 * and `checkQueryPatterns` directly.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { rmSync } from 'node:fs';
import { initParsers, initializeLanguages, LanguageRegistry } from '../languages/index.js';
import { parseFile } from '../languages/adapterBridge.js';
import type { LanguageAdapter } from '../languages/types.js';
import { runLoopQueriesSlice, runDataAccessSlice } from '../phase/runner.js';
import { checkQueryPatterns } from '../analyzers/universal/schema/codeAnalysis.js';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let tsAdapter: LanguageAdapter;
let tmpDir: string;

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  tsAdapter = LanguageRegistry.getInstance().getAdapterForFile('test.ts')!;
  if (!tsAdapter) throw new Error('TypeScript adapter not registered');
  tmpDir = await mkdtemp(join(tmpdir(), 'ca-testfile-excl-'));
}, 30_000);

/** Parse a snippet written to `filePath` and run the data-access slices. */
async function dataAccessViolationsAt(code: string, filePath: string): Promise<any[]> {
  await writeFile(filePath, code, 'utf-8');
  const sourceCode = await readFile(filePath, 'utf-8');
  const [loop, data] = await Promise.all([
    runLoopQueriesSlice([{ path: filePath, content: sourceCode }], undefined, 'sqlite'),
    runDataAccessSlice([{ path: filePath, content: sourceCode }], undefined, 'sqlite'),
  ]);
  return [...loop, ...data].map((f) => ({ ...f, rule: f.ruleId }));
}

/** A loop that eagerly queries on every iteration — a genuine N+1 in production code. */
const LOOP_QUERY = `const db: D1Database = getDb();
export function sweep(ids: string[]) {
  for (const id of ids) {
    db.prepare("SELECT * FROM items WHERE id = ?").bind(id).all();
  }
}
`;

/** An unfiltered UPDATE — a mass-mutation foot-gun, fires unfiltered-query. */
const UNFILTERED = `const db: D1Database = getDb();
export function nuke() {
  return db.exec("UPDATE users SET active = 0");
}
`;

describe('query-shape rules carry no test-file predicate — configuration alone decides', () => {
  it('loop-query fires on a normal source file', async () => {
    const vs = await dataAccessViolationsAt(LOOP_QUERY, join(tmpDir, 'sweep.ts'));
    expect(vs.some((v) => v.rule === 'loop-query')).toBe(true);
  });

  it('loop-query fires on a *.test.ts file that reaches it', async () => {
    const vs = await dataAccessViolationsAt(LOOP_QUERY, join(tmpDir, 'sweep.test.ts'));
    expect(vs.some((v) => v.rule === 'loop-query')).toBe(true);
  });

  it('loop-query fires on a file under tests/', async () => {
    await mkdir(join(tmpDir, 'tests'), { recursive: true });
    const vs = await dataAccessViolationsAt(LOOP_QUERY, join(tmpDir, 'tests', 'sweep.ts'));
    expect(vs.some((v) => v.rule === 'loop-query')).toBe(true);
  });

  it('unfiltered-query fires on a normal source file', async () => {
    const vs = await dataAccessViolationsAt(UNFILTERED, join(tmpDir, 'all.ts'));
    expect(vs.some((v) => v.rule === 'unfiltered-query')).toBe(true);
  });

  it('unfiltered-query fires on a *.test.ts file that reaches it', async () => {
    const vs = await dataAccessViolationsAt(UNFILTERED, join(tmpDir, 'all.test.ts'));
    expect(vs.some((v) => v.rule === 'unfiltered-query')).toBe(true);
  });

  it('too-many-queries fires on a *.test.ts file that reaches it', async () => {
    const source = [
      'function f() {',
      '  db.query("SELECT 1"); db.query("SELECT 2"); db.query("SELECT 3");',
      '  db.query("SELECT 4"); db.query("SELECT 5"); db.query("SELECT 6");',
      '}',
    ].join('\n');
    const filePath = join(tmpDir, 'many.test.ts');
    const ast = parseFile(filePath, source)!;
    const violations = checkQueryPatterns(ast, tsAdapter, source, {} as any);
    expect(violations.filter((v) => v.rule === 'too-many-queries')).toHaveLength(1);
  });
});

afterAll(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});
