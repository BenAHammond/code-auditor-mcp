/**
 * `dismiss <fingerprint>` finds the finding a fingerprint names in what earlier
 * runs reported, without re-running an audit: the gate run that printed the
 * fingerprint recorded it. So a finding the edit's own run reported can still
 * be dismissed after that edit is committed, when no fresh audit raises it any
 * more (a deleted test file's weakened-test). A fingerprint no run reported is
 * refused with a message saying where fingerprints come from, and so is one
 * whose last report is more than 30 days old, even before a newer run prunes it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeGit, resetGit } from '../../../test/hermetic/git.js';
import { runCliInProcess } from '../../../test/hermetic/cli.js';

const FAKE_HEAD = '0123456789abcdef0123456789abcdef01234567\n';
const SPEC = ["import { it, expect } from 'vitest';", "import { price } from './price.js';", "it('p', () => {", '  expect(price(2)).toBe(4);', '});'];
const dirs: string[] = [];
let dir = '';

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-dismiss-recorded-')));
  dirs.push(dir);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), '{"name":"dr","type":"module"}\n');
  writeFileSync(join(dir, 'src/price.ts'), '/** p */\nexport function price(n: number): number {\n  return n * 2;\n}\n');
});
afterEach(() => resetGit());
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Stub git: the edit deletes src/price.spec.ts while price.ts stays, or (committed) nothing is changed. */
function stubGit(committed: boolean): void {
  const diff = [
    'diff --git a/src/price.spec.ts b/src/price.spec.ts', 'deleted file mode 100644', '--- a/src/price.spec.ts', '+++ /dev/null',
    `@@ -1,${SPEC.length} +0,0 @@`, ...SPEC.map((l) => `-${l}`), '',
  ].join('\n');
  fakeGit(({ args }) => {
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${dir}\n`;
    if (args[0] === 'rev-parse' && args[1] === '--verify') return FAKE_HEAD;
    if (committed) return '';
    if (args[0] === 'diff' && args.includes('--diff-filter=D')) return 'src/price.spec.ts\n';
    if (args[0] === 'diff' && args.includes('-U0')) return diff;
    if (args[0] === 'diff' && args.includes('--name-only')) return 'src/price.spec.ts\n';
    return '';
  });
}

describe('dismiss a fingerprint an earlier run reported', () => {
  it('records it after the edit is committed, from the run that printed it', async () => {
    stubGit(false);
    const gate = await runCliInProcess(['changed', '--json', '-p', dir, join(dir, 'src/price.ts')], { cwd: dir, env: { CODE_AUDITOR_TELEMETRY: '0' } });
    const weakened = (JSON.parse(gate.stdout).violations as Array<{ rule: string; fingerprint: string }>).filter((v) => v.rule === 'weakened-test');
    expect(weakened.length).toBeGreaterThan(0);
    resetGit();

    stubGit(true);
    const dismissed = await runCliInProcess(['dismiss', weakened[0].fingerprint, '--reason', 'the spec moved to an e2e test', '--no-telemetry', '-p', dir], { cwd: dir, env: { CODE_AUDITOR_TELEMETRY: '0' } });
    expect(dismissed.stderr).not.toContain('no finding matches');
    expect(dismissed.exitCode).toBe(0);
    const entries = JSON.parse(readFileSync(join(dir, '.codeauditor.dismissals.json'), 'utf8')).entries as Array<{ fingerprint: string; rule: string; reason: string }>;
    expect(entries.map((e) => [e.fingerprint, e.rule, e.reason])).toEqual([[weakened[0].fingerprint, 'weakened-test', 'the spec moved to an e2e test']]);
  });

  it('refuses a fingerprint last reported more than 30 days ago, before any newer run prunes it', async () => {
    stubGit(false);
    const gate = await runCliInProcess(['changed', '--json', '-p', dir, join(dir, 'src/price.ts')], { cwd: dir, env: { CODE_AUDITOR_TELEMETRY: '0' } });
    const weakened = (JSON.parse(gate.stdout).violations as Array<{ rule: string; fingerprint: string }>).filter((v) => v.rule === 'weakened-test');
    expect(weakened.length).toBeGreaterThan(0);
    resetGit();

    stubGit(true);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + 31 * 24 * 60 * 60 * 1000);
      const refused = await runCliInProcess(['dismiss', weakened[0].fingerprint, '--reason', 'expired', '--no-telemetry', '-p', dir], { cwd: dir, env: { CODE_AUDITOR_TELEMETRY: '0' } });
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain('No audit of this project reported it in the last 30 days');
      const entries = JSON.parse(readFileSync(join(dir, '.codeauditor.dismissals.json'), 'utf8')).entries as Array<{ reason: string }>;
      expect(entries.map((e) => e.reason)).not.toContain('expired');
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a fingerprint no run reported, saying where fingerprints come from', async () => {
    stubGit(true);
    const refused = await runCliInProcess(['dismiss', 'f'.repeat(64), '--reason', 'r', '--no-telemetry', '-p', dir], { cwd: dir, env: { CODE_AUDITOR_TELEMETRY: '0' } });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain('No audit of this project reported it in the last 30 days');
    expect(refused.stderr).toContain('"fingerprint" field');
  });
});
