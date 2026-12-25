/**
 * A member call such as `client.conversations.history()` does not make an
 * unrelated free function `history` in another file reachable — end to end
 * through the CLI (card a-member-call-counts-as-a-call-to-a-same-named-free-function).
 *
 * - a.ts declares a non-exported module-level `history()` that nothing invokes;
 *   b.ts invokes `client.conversations.history()` on an imported object. The
 *   audit reports `history` in a.ts as orphaned-nodes.
 * - A call through the defining module's namespace import (`audit.history()`)
 *   still reaches it, so it is not reported.
 *
 * - A Go orphan that only a test calls says so and names the test; one nothing
 *   calls says to delete it (the test file is left out of the run by the
 *   default excludePaths). Go tests share their package, so they can call an
 *   unexported function; a TypeScript test can only call an export, and an
 *   export is never an orphan.
 *
 * Integration suite — runs the CLI in-process (test/hermetic/cli.ts).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess } from '../../../test/hermetic/cli.js';


async function audit(dir: string): Promise<any> {
  const out = path.join(dir, '.ca-out');
  // A non-zero exit (findings) still writes the report; reading it decides.
  await runCliInProcess(['audit', '--path', '.', '--format', 'json', '--output', out], {
    cwd: dir,
    env: { CODE_AUDITOR_DATA_DIR: undefined, XDG_CACHE_HOME: path.join(dir, '.ca-cache'), NO_COLOR: '1', FORCE_COLOR: '0' },
  });
  return JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf8'));
}

function write(dir: string, rel: string, text: string): void {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
}

/** One finding of the JSON report, as far as these checks read it. */
interface ReportViolation { rule: string; file: string; line: number; message: string }

function orphanMessages(report: { analyzerResults: Record<string, { violations?: ReportViolation[] }> }, dir: string): Record<string, string> {
  return Object.fromEntries((report.analyzerResults['dependency-graph']?.violations ?? [])
    .filter((v) => v.rule === 'orphaned-nodes')
    .map((v) => [`${path.relative(dir, v.file)}:${v.line}`, v.message]));
}

function orphanSymbols(report: any, dir: string): string[] {
  return (report.analyzerResults['dependency-graph']?.violations ?? [])
    .filter((v: any) => v.rule === 'orphaned-nodes')
    .map((v: any) => `${path.relative(dir, v.file)}:${v.line}`);
}

const A_TS =
  'function history(): string[] {\n' +
  '  return [];\n' +
  '}\n' +
  '\n' +
  'export const examples = 1;\n';

describe('orphaned-nodes — a same-named member call does not hide an orphan (CLI end to end)', () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-member-call-')));
    write(dir, 'package.json', '{"name":"proj","type":"module"}\n');
    write(dir, 'src/client.ts', 'export const client: any = {};\n');
    write(dir, 'src/a.ts', A_TS);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports history in a.ts when b.ts only invokes client.conversations.history()', async () => {
    write(
      dir,
      'src/b.ts',
      "import { client } from './client.js';\n\n" +
        'export async function readChannel(): Promise<unknown> {\n' +
        "  return client.conversations.history({ channel: 'c' });\n" +
        '}\n',
    );
    expect(orphanSymbols(await audit(dir), dir)).toContain('src/a.ts:1');
  });

  it('does not report history when b.ts calls it through a namespace import of a.ts', async () => {
    write(
      dir,
      'src/b.ts',
      "import * as examples from './a.js';\n\n" +
        'export function readAudit(): unknown {\n' +
        '  return examples.history();\n' +
        '}\n',
    );
    expect(orphanSymbols(await audit(dir), dir)).not.toContain('src/a.ts:1');
  });
});

describe('orphaned-nodes — which tests, if any, are an orphan\'s only callers (CLI end to end)', () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-test-only-orphan-')));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('Go: names the _test.go file that is the only caller, and says delete when nothing calls it', async () => {
    write(dir, 'go.mod', 'module example.com/proj\n\ngo 1.22\n');
    write(dir, 'region/region.go', [
      'package region',
      '',
      'func Default() string { return "us-east-1" }',
      '',
      'func stackRegion(name string) string {',
      '\tif name == "west" {',
      '\t\treturn "us-west-2"',
      '\t}',
      '\treturn Default()',
      '}',
      '',
      'func unusedHelper() int { return 1 }',
      '',
    ].join('\n'));
    write(dir, 'region/region_test.go', [
      'package region',
      '',
      'import "testing"',
      '',
      'func TestStackRegion(t *testing.T) {',
      '\tif stackRegion("west") != "us-west-2" {',
      '\t\tt.Fatal("west")',
      '\t}',
      '}',
      '',
    ].join('\n'));
    write(dir, 'main.go', 'package main\n\nimport "example.com/proj/region"\n\nfunc main() { println(region.Default()) }\n');
    const messages = orphanMessages(await audit(dir), dir);
    expect(messages['region/region.go:5']).toContain('only tests call it (region/region_test.go)');
    expect(messages['region/region.go:12']).toContain('nothing in the analyzed code calls or references it');
    expect(messages['region/region.go:12']).toContain('none of the 1 test files read for this run calls it');
  });
});
