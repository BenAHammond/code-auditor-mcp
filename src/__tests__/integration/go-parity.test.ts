/**
 * Go parity, end to end: the real CLI audit over test-fixtures/go/parity, at
 * default thresholds. Every rule that declares a Go `reads` arm has a row in
 * EXPECTED naming the Go symbol it must report. A rule that claims to read Go
 * but stays silent on its fixture fails here.
 *
 * The fixture is valid Go (gofmt-clean, `go vet` clean).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { accessSync, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const APP = path.resolve(__dirname, '../../..');
const FIXTURE = path.join(APP, 'test-fixtures/go/parity');

type Violation = { rule: string; file: string; line?: number; message: string };

/** rule id → [fixture file, a substring of the message naming the symbol]. */
const EXPECTED: ReadonlyArray<readonly [rule: string, file: string, names: string]> = [
  ['function-length', 'solid/solid.go', '"LongFunction"'],
  ['solid/method-complexity', 'solid/solid.go', '"Branchy"'],
  ['parameter-count', 'solid/solid.go', '"ManyParams" has 7 parameters'],
  ['interface-size', 'solid/solid.go', '"Everything" has 26 members'],
  ['solid/class-size', 'solid/solid.go', '"Service" has 21 methods'],
];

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
      timeout: 90_000,
      env: { ...process.env, CODE_AUDITOR_DATA_DIR: path.join(cwd, '.ca-data'), CODE_AUDITOR_TELEMETRY: '0', NO_COLOR: '1' },
    });
    return 0;
  } catch (err: any) {
    return err.status ?? 1;
  }
}

describe('Go parity: every Go-reading rule reports its Go fixture', () => {
  let dir: string;
  let proj: string;
  let violations: Violation[];

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-go-parity-')));
    proj = path.join(dir, 'proj');
    cpSync(FIXTURE, proj, { recursive: true });
    const out = path.join(dir, 'out');
    expect([0, 2]).toContain(audit(proj, out));
    const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf-8'));
    violations = Object.values(report.analyzerResults as Record<string, { violations?: Violation[] }>)
      .flatMap((r) => r.violations ?? []);
  }, 180_000);

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it.each(EXPECTED)('%s reports %s (%s)', (rule, file, names) => {
    const hits = violations.filter((v) => v.rule === rule && path.relative(proj, v.file) === file && v.message.includes(names));
    expect(hits, `${rule} on ${file}; got ${JSON.stringify(violations.filter((v) => v.rule === rule).map((v) => v.message))}`).toHaveLength(1);
  });
});
