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
 * Integration suite — spawns the CLI (dist/cli.js when built, else tsx).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { accessSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const APP = path.resolve(__dirname, '../../..');

function withoutDataDir(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const { CODE_AUDITOR_DATA_DIR: _drop, ...rest } = env;
  return rest;
}

function audit(dir: string): any {
  const dist = path.join(APP, 'dist/cli.js');
  let cmd: string;
  let argv: string[];
  try {
    accessSync(dist);
    cmd = process.execPath;
    argv = [dist];
  } catch {
    cmd = 'npx';
    argv = ['tsx', path.join(APP, 'src/cli.ts')];
  }
  const out = path.join(dir, '.ca-out');
  try {
    execFileSync(cmd, [...argv, 'audit', '--path', '.', '--format', 'json', '--output', out], {
      cwd: dir,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 60_000,
      env: { ...withoutDataDir(process.env), XDG_CACHE_HOME: path.join(dir, '.ca-cache'), NO_COLOR: '1', FORCE_COLOR: '0' },
    });
  } catch {
    // A non-zero exit (findings) still writes the report; reading it decides.
  }
  return JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf8'));
}

function write(dir: string, rel: string, text: string): void {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), text);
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

  it('reports history in a.ts when b.ts only invokes client.conversations.history()', () => {
    write(
      dir,
      'src/b.ts',
      "import { client } from './client.js';\n\n" +
        'export async function readChannel(): Promise<unknown> {\n' +
        "  return client.conversations.history({ channel: 'c' });\n" +
        '}\n',
    );
    expect(orphanSymbols(audit(dir), dir)).toContain('src/a.ts:1');
  });

  it('does not report history when b.ts calls it through a namespace import of a.ts', () => {
    write(
      dir,
      'src/b.ts',
      "import * as examples from './a.js';\n\n" +
        'export function readAudit(): unknown {\n' +
        '  return examples.history();\n' +
        '}\n',
    );
    expect(orphanSymbols(audit(dir), dir)).not.toContain('src/a.ts:1');
  });
});
