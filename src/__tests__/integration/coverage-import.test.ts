/**
 * Coverage import, end to end through the CLI: audit a project (which indexes
 * its functions), import a coverage file, and read `coverage --json` back.
 * The report's untested list names every function the import did not mark
 * covered, so the covered set is exactly what the file was read as.
 * - lcov (.info), Istanbul (coverage-final.json) and a Go cover profile are
 *   each detected from their content and matched to the indexed functions by
 *   file and declaration line. The Go profile's module-qualified paths are
 *   mapped through go.mod's module path.
 * - lcov records for one file merge; an Istanbul report nested under a
 *   `coverage` key is read; a malformed Go profile fails the import, naming
 *   the line, and leaves the previous coverage in place.
 * - `coverage import --project-root P`, run from another directory, matches
 *   against P's index and writes into it, and `coverage --project-root P`
 *   reports on P.
 *
 * Integration suite — the in-process CLI on the in-memory filesystem.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { runCliInProcess, type CliResult } from '../../../test/hermetic/cli.js';

const ENV = { CODE_AUDITOR_TELEMETRY: '0' };

const ORDERS_TS = [
  '/** Places an order. */', // 1
  'export function placeOrder(id: string): string {', // 2
  '  return `placed ${id}`;', // 3
  '}', // 4
  '', // 5
  '/** Cancels an order. */', // 6
  'export function cancelOrder(id: string): string {', // 7
  '  return `cancelled ${id}`;', // 8
  '}', // 9
  '',
].join('\n');

const ORDERS_GO = [
  'package pkg', // 1
  '', // 2
  '// PlaceOrder places an order.', // 3
  'func PlaceOrder() int {', // 4
  '\treturn 1', // 5
  '}', // 6
  '', // 7
  '// CancelOrder cancels an order.', // 8
  'func CancelOrder() int {', // 9
  '\treturn 2', // 10
  '}', // 11
  '',
].join('\n');

const ALL = ['CancelOrder', 'PlaceOrder', 'cancelOrder', 'placeOrder'];

let project: string;
let elsewhere: string;

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), text);
  }
}

async function cli(args: string[], cwd: string): Promise<CliResult> {
  return runCliInProcess(args, { cwd, env: ENV });
}

/** The functions `coverage --json` reports covered: every indexed function not on the untested list. */
async function coveredFunctions(cwd: string, extra: string[] = []): Promise<{ covered: string[]; count: number }> {
  const out = await cli(['coverage', '--json', ...extra], cwd);
  const report = JSON.parse(out.stdout) as { coveredFunctions: number; untestedTopDecile: Array<{ functionName: string }> };
  const untested = new Set(report.untestedTopDecile.map((f) => f.functionName));
  return { covered: ALL.filter((name) => !untested.has(name)), count: report.coveredFunctions };
}

describe('coverage import', () => {
  beforeAll(async () => {
    project = await realpath(await mkdtemp(join(tmpdir(), 'ca-coverage-')));
    elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'ca-coverage-other-')));
    await writeTree(project, {
      'package.json': JSON.stringify({ name: 'cov', version: '1.0.0' }),
      'go.mod': 'module example.com/app\n\ngo 1.22\n',
      'src/orders.ts': ORDERS_TS,
      'pkg/orders.go': ORDERS_GO,
      'lcov.info': 'TN:\nSF:src/orders.ts\nFN:2,placeOrder\nFNDA:1,placeOrder\nDA:2,1\nDA:3,1\nDA:7,0\nDA:8,0\nBRDA:3,0,0,1\nend_of_record\n',
      'coverage-final.json': JSON.stringify({
        [join(project, 'src/orders.ts')]: {
          path: join(project, 'src/orders.ts'),
          statementMap: {
            0: { start: { line: 3, column: 2 }, end: { line: 3, column: 24 } },
            1: { start: { line: 8, column: 2 }, end: { line: 8, column: 27 } },
            2: { start: { line: 7, column: 0 }, end: { line: 9, column: 1 } },
            3: { start: { line: 2, column: 0 }, end: { line: 4, column: 1 } },
          },
          fnMap: {
            0: { name: 'placeOrder', decl: { start: { line: 2, column: 16 }, end: { line: 2, column: 26 } }, loc: { start: { line: 2, column: 0 }, end: { line: 4, column: 1 } } },
            1: { name: 'cancelOrder', decl: { start: { line: 7, column: 16 }, end: { line: 7, column: 27 } }, loc: { start: { line: 7, column: 0 }, end: { line: 9, column: 1 } } },
          },
          branchMap: {},
          s: { 0: 0, 1: 4, 2: 4, 3: 0 },
          f: { 0: 0, 1: 4 },
          b: {},
        },
      }),
      'split.info': 'TN:a\nSF:src/orders.ts\nDA:2,0\nend_of_record\nTN:b\nSF:src/orders.ts\nDA:7,3\nend_of_record\nTN:c\nSF:src/orders.ts\nDA:2,2\nend_of_record\n',
      'bad.out': 'mode: set\nexample.com/app/pkg/orders.go:4.24,6.2 1 1\nexample.com/app/pkg/orders.go:9.25 1\n',
      'cover.out': 'mode: count\nexample.com/app/pkg/orders.go:4.24,6.2 1 3\nmode: count\nexample.com/app/pkg/orders.go:9.25,11.2 1 0\n',
    });
    await writeTree(elsewhere, { 'package.json': JSON.stringify({ name: 'other', version: '1.0.0' }) });
    const audit = await cli(['audit', '-f', 'json', '-o', join(project, '.audit-out')], project);
    expect([0, 1, 2]).toContain(audit.exitCode);
  }, 180_000);

  afterAll(async () => {
    await rm(project, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  });

  it('lcov: the function whose declaration line ran is covered, and nothing else', async () => {
    const imported = await cli(['coverage', 'import', 'lcov.info'], project);
    expect(imported.stdout).toMatch(/Format:\s+lcov/);
    expect(imported.stdout).toMatch(/Entries:\s+1\b/);
    expect(await coveredFunctions(project)).toEqual({ covered: ['placeOrder'], count: 1 });
  });

  it('Istanbul: a statement that ran marks its line covered, and one that never ran does not', async () => {
    const imported = await cli(['coverage', 'import', 'coverage-final.json'], project);
    expect(imported.stdout).toMatch(/Format:\s+istanbul/);
    expect(await coveredFunctions(project)).toEqual({ covered: ['cancelOrder'], count: 1 });
  });

  it('Go: module-qualified profile paths map through go.mod, and a block that never ran is uncovered', async () => {
    const imported = await cli(['coverage', 'import', 'cover.out'], project);
    expect(imported.stdout).toMatch(/Format:\s+go/);
    expect(await coveredFunctions(project)).toEqual({ covered: ['PlaceOrder'], count: 1 });
  });

  it('lcov: records for the same file merge, and a line any record ran is covered', async () => {
    await cli(['coverage', 'import', 'split.info'], project);
    expect(await coveredFunctions(project)).toEqual({ covered: ['cancelOrder', 'placeOrder'], count: 2 });
  });

  it('Istanbul: a report nested under a `coverage` key is read', async () => {
    const flat = JSON.parse(await readFile(join(project, 'coverage-final.json'), 'utf-8'));
    await writeFile(join(project, 'nested.json'), JSON.stringify({ coverage: flat }));
    await cli(['coverage', 'import', 'nested.json'], project);
    expect(await coveredFunctions(project)).toEqual({ covered: ['cancelOrder'], count: 1 });
  });

  it('Go: a malformed profile fails the import, names the line, and keeps the previous coverage', async () => {
    await cli(['coverage', 'import', 'cover.out'], project);
    const bad = await cli(['coverage', 'import', 'bad.out'], project);
    expect(bad.exitCode).toBe(1);
    expect(bad.stderr).toMatch(/line 3/);
    expect(await coveredFunctions(project)).toEqual({ covered: ['PlaceOrder'], count: 1 });
  });

  it('--project-root from another directory reads and writes that project\'s index', async () => {
    const imported = await cli(['coverage', 'import', join(project, 'lcov.info'), '--project-root', project], elsewhere);
    expect(imported.stdout).toMatch(/Entries:\s+1\b/);
    expect(await coveredFunctions(elsewhere, ['--project-root', project])).toEqual({ covered: ['placeOrder'], count: 1 });
  });
});
