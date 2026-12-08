/**
 * Lua duplication readings, end to end through the CLI: `code-audit audit`
 * over the four mobster@017f25b files copied verbatim into
 * test-fixtures/lua/duplication, and over test-fixtures/lua/distinct.
 *
 * Integration suite — spawns the CLI (dist/cli.js when built, else tsx).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { accessSync, cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const APP = path.resolve(__dirname, '../../..');
const FIXTURES = path.join(APP, 'test-fixtures/lua');

interface Violation { rule?: string; ruleId?: string; file: string; line: number; message: string }

function audit(dir: string): { exitCode: number; stderr: string; violations: Violation[]; coverage: Array<{ ruleId: string; state: string }> } {
  const dist = path.join(APP, 'dist/cli.js');
  let cmd = process.execPath;
  let argv: string[];
  try {
    accessSync(dist);
    argv = [dist];
  } catch {
    cmd = 'npx';
    argv = ['tsx', path.join(APP, 'src/cli.ts')];
  }
  const out = path.join(dir, '.ca-out');
  const { CODE_AUDITOR_DATA_DIR: _drop, ...env } = process.env;
  let exitCode = 0;
  let stderr = '';
  try {
    execFileSync(cmd, [...argv, 'audit', '--path', '.', '--format', 'json', '--output', out], {
      cwd: dir,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 60_000,
      env: { ...env, XDG_CACHE_HOME: path.join(dir, '.ca-cache'), NO_COLOR: '1', FORCE_COLOR: '0' },
    });
  } catch (err: any) {
    exitCode = err.status ?? 1;
    stderr = err.stderr ?? '';
  }
  const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf8'));
  const violations = (report.analyzerResults.dry?.violations ?? []) as Violation[];
  return { exitCode, stderr, violations, coverage: report.metadata.coverage };
}

const ruleOf = (v: Violation): string | undefined => v.ruleId ?? v.rule;

describe('Lua duplication — CLI end to end', () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-lua-dup-')));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('Repeated literal + Repeated block: mobster@017f25b readings name both locations', () => {
    cpSync(path.join(FIXTURES, 'duplication'), dir, { recursive: true });
    const { exitCode, stderr, violations } = audit(dir);
    expect(exitCode, stderr).toBe(0);

    const gold = violations.filter((v) => ruleOf(v) === 'duplicate-string-literal' && v.message.includes('UI-GoldIcon'));
    expect(gold).toHaveLength(1);
    expect(gold[0].message).toContain(`${path.join(dir, 'UI/MapPins.lua')}:9`);
    expect(gold[0].message).toContain(`${path.join(dir, 'UI/Nameplates.lua')}:6`);

    const secret = violations.filter((v) => ruleOf(v) === 'dry/duplicate' && v.message.includes('isSecret'));
    expect(secret).toHaveLength(1);
    expect(path.relative(dir, secret[0].file)).toBe('Probe.lua');
    expect(secret[0].line).toBe(17);
    expect(secret[0].message).toContain(`First occurrence at ${path.join(dir, 'Core.lua')}:79`);
  });

  it('Distinct code clean: no duplication reading over two functions sharing only keywords and short expressions', () => {
    cpSync(path.join(FIXTURES, 'distinct'), dir, { recursive: true });
    const { exitCode, stderr, violations, coverage } = audit(dir);
    expect(exitCode, stderr).toBe(0);
    expect(violations).toEqual([]);
    // The rules ran over the Lua (clean), rather than not applying to it.
    const state = Object.fromEntries(coverage.map((c) => [c.ruleId, c.state]));
    expect(state['duplicate-string-literal']).toBe('clean');
    expect(state['dry/duplicate']).toBe('clean');
  });
});
