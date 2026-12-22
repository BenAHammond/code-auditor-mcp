/**
 * Lua duplication readings, end to end through the CLI: `code-audit audit`
 * over the four mobster@017f25b files copied verbatim into
 * test-fixtures/lua/duplication, and over test-fixtures/lua/distinct.
 *
 * Integration suite — runs the CLI in-process (test/hermetic/cli.ts).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess } from '../../../test/hermetic/cli.js';

const APP = path.resolve(__dirname, '../../..');
const FIXTURES = path.join(APP, 'test-fixtures/lua');

interface Violation { rule?: string; ruleId?: string; file: string; line: number; message: string }

async function audit(dir: string): Promise<{ exitCode: number; stderr: string; violations: Violation[]; coverage: Array<{ ruleId: string; state: string }> }> {
  const out = path.join(dir, '.ca-out');
  const { exitCode, stderr } = await runCliInProcess(['audit', '--path', '.', '--format', 'json', '--output', out], {
    cwd: dir,
    env: { CODE_AUDITOR_DATA_DIR: undefined, XDG_CACHE_HOME: path.join(dir, '.ca-cache'), NO_COLOR: '1', FORCE_COLOR: '0' },
  });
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

  it('Repeated literal + Repeated block: mobster@017f25b readings name both locations', async () => {
    cpSync(path.join(FIXTURES, 'duplication'), dir, { recursive: true });
    const { exitCode, stderr, violations } = await audit(dir);
    expect(exitCode, stderr).toBe(0);

    const gold = violations.filter((v) => ruleOf(v) === 'duplicate-string-literal' && v.message.includes('UI-GoldIcon'));
    expect(gold).toHaveLength(1);
    // Other sites are named relative to the project root (1c453ee0), never by this machine's path.
    expect(gold[0].message).not.toContain(dir);
    expect(gold[0].message).toContain('UI/MapPins.lua:9');
    expect(gold[0].message).toContain('UI/Nameplates.lua:6');

    const secret = violations.filter((v) => ruleOf(v) === 'dry/duplicate' && v.message.includes('isSecret'));
    expect(secret).toHaveLength(1);
    expect(path.relative(dir, secret[0].file)).toBe('Probe.lua');
    expect(secret[0].line).toBe(17);
    expect(secret[0].message).toContain('First occurrence at Core.lua:79');
  });

  it('Distinct code clean: no duplication reading over two functions sharing only keywords and short expressions', async () => {
    cpSync(path.join(FIXTURES, 'distinct'), dir, { recursive: true });
    const { exitCode, stderr, violations, coverage } = await audit(dir);
    expect(exitCode, stderr).toBe(0);
    expect(violations).toEqual([]);
    // The rules ran over the Lua (clean), rather than not applying to it.
    const state = Object.fromEntries(coverage.map((c) => [c.ruleId, c.state]));
    expect(state['duplicate-string-literal']).toBe('clean');
    expect(state['dry/duplicate']).toBe('clean');
  });
});
