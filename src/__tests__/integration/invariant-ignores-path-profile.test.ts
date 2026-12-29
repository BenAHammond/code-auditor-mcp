/**
 * Invariants ignore path profiles and always gate: a profile that takes a
 * directory out of the gate (`excludeFromGate`) holds out the built-in rules'
 * findings there, but never an invariant the project declared for it; one that
 * takes it out of analysis (`excludeFromAnalysis`) skips the built-in rules
 * there, but never the invariants. Driven
 * through `changed --json`, the hook's contract: exit 2 when a finding blocks.
 *
 * Integration suite — the real CLI in-process, on the in-memory overlay.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { runCliInProcess } from '../../../test/hermetic/cli.js';

const ENV = { CODE_AUDITOR_TELEMETRY: '0', CLAUDE_PROJECT_DIR: undefined };
const LEGACY = [{ name: 'legacy', paths: ['src/**'], overrides: { excludeFromGate: true } }];
let project: string;

/** Run `changed --json` on src/a.ts under `config`; the exit code and the rules it reports. */
async function changed(config: object): Promise<{ exitCode: number; rules: string[] }> {
  await writeFile(join(project, '.codeauditor.json'), JSON.stringify(config));
  const out = await runCliInProcess(['changed', '--json', 'src/a.ts'], { cwd: project, env: ENV });
  return { exitCode: out.exitCode, rules: (JSON.parse(out.stdout) as { violations: Array<{ rule: string }> }).violations.map((v) => v.rule) };
}

beforeAll(async () => {
  project = await realpath(await mkdtemp(join(tmpdir(), 'ca-inv-profile-')));
  await mkdir(join(project, 'src'));
  await writeFile(join(project, 'package.json'), '{"name":"p","type":"module"}\n');
  await writeFile(join(project, 'src/a.ts'), "import _ from 'lodash';\n\nexport const x = _.identity(1);\n");
});
afterAll(async () => {
  await rm(project, { recursive: true, force: true });
});

describe('a path profile excluding a directory from the gate', () => {
  it('still blocks on an invariant there', async () => {
    const rules = [{ id: 'no-lodash', kind: 'import-ban', severity: 'critical', module: 'lodash', message: 'Use the standard library' }];
    const out = await changed({ rules, pathProfiles: LEGACY });
    expect(out.rules).toContain('no-lodash');
    expect(out.exitCode).toBe(2);
  }, 60_000);

  it('holds out the built-in findings there', async () => {
    const out = await changed({ pathProfiles: LEGACY });
    expect(out.rules.length).toBeGreaterThan(0);
    expect(out.exitCode).toBe(0);
  }, 60_000);
});

describe('a path profile taking a directory out of analysis', () => {
  const SKIPPED = [{ name: 'vendored', paths: ['src/**'], overrides: { excludeFromAnalysis: true } }];
  const rules = [{ id: 'no-lodash', kind: 'import-ban', severity: 'critical', module: 'lodash', message: 'Use the standard library' }];

  it('still blocks on an invariant there', async () => {
    const out = await changed({ rules, pathProfiles: SKIPPED });
    expect(out.rules).toEqual(['no-lodash']);
    expect(out.exitCode).toBe(2);
  }, 60_000);
});
