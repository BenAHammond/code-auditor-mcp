/**
 * A file the repository declares generated with `linguist-generated` in
 * `.gitattributes` is audited as context only: no finding is reported in it,
 * and the run's diagnostics name it as generated — the same as a file with
 * Go's `// Code generated … DO NOT EDIT.` header.
 *
 * Integration suite — runs the built CLI on a temporary git repository.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { accessSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const APP = path.resolve(__dirname, '../../..');

/** Run `code-audit audit` on `cwd`, writing JSON to `out`; returns the exit code. */
function audit(cwd: string, out: string): number {
  const dist = path.join(APP, 'dist/cli.js');
  let cmd = process.execPath;
  let argv = [dist];
  try {
    accessSync(dist);
  } catch {
    cmd = 'npx';
    argv = ['tsx', path.join(APP, 'src/cli.ts')];
  }
  try {
    execFileSync(cmd, [...argv, 'audit', '--path', '.', '--format', 'json', '--output', out], {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, CODE_AUDITOR_TELEMETRY: '0', XDG_CACHE_HOME: path.join(cwd, '..', 'cache'), CODE_AUDITOR_DATA_DIR: path.join(cwd, '..', 'data') },
    });
    return 0;
  } catch (e) {
    return (e as { status?: number }).status ?? 1;
  }
}

/** An undocumented eight-parameter function — fires parameter-count (and
 *  function-documentation) in its own file. */
const eightParams = (name: string) =>
  `export function ${name}(a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number): number {\n  return a + b + c + d + e + f + g + h;\n}\n`;

describe('linguist-generated in .gitattributes', () => {
  let dir: string;
  let filesWithFindings: Set<string>;
  let generatedMessage: string;

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-gitattr-')));
    const proj = path.join(dir, 'proj');
    mkdirSync(path.join(proj, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: proj });
    writeFileSync(path.join(proj, '.gitattributes'), 'src/client.ts linguist-generated\n');
    writeFileSync(path.join(proj, 'src/client.ts'), eightParams('clientSum'));
    writeFileSync(path.join(proj, 'src/hand.ts'), eightParams('handSum'));
    const out = path.join(dir, 'out');
    expect([0, 2]).toContain(audit(proj, out));
    const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
    filesWithFindings = new Set(
      Object.values(report.analyzerResults as Record<string, { violations?: Array<{ file: string }> }>)
        .flatMap((r) => r.violations ?? [])
        .map((v) => path.basename(v.file)),
    );
    const diagnostics = (report.metadata?.diagnostics ?? []) as Array<{ kind?: string; message: string }>;
    generatedMessage = diagnostics.find((d) => d.kind === 'generated-excluded')?.message ?? '';
  }, 180_000);

  afterAll(() => {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('reports nothing in the declared-generated file', () => {
    expect(filesWithFindings.has('client.ts')).toBe(false);
  });

  it('still audits the same shape of hand-written file', () => {
    expect(filesWithFindings.has('hand.ts')).toBe(true);
  });

  it('names the file as generated', () => {
    expect(generatedMessage).toContain('src/client.ts');
    expect(generatedMessage).toContain('linguist-generated');
  });
});
