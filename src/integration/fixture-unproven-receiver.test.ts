/**
 * sql-injection-risk never reads a query it could not judge as clean.
 *
 * Fixtures (tests/fixtures/unproven-receiver), no node_modules:
 *   unproven/ — `this.db.query('… id = ' + id)` where `db` is a constructor
 *               parameter typed `Pool`: the receiver cannot be proven a handle.
 *   proven/   — the same query on a module-level `new Pool()`.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { runCli } from '../cli-integration.spec';

/** Audit one fixture directory and return its JSON report. */
async function audit(name: string, dirs: string[]): Promise<any> {
  const testDir = await mkdtemp(join(tmpdir(), `ca-unproven-${name}-`));
  dirs.push(testDir);
  const fixtureDir = join(__dirname, '..', '..', 'tests', 'fixtures', 'unproven-receiver', name);
  execSync(`cp -r "${fixtureDir}/." "${testDir}/"`, { encoding: 'utf-8' });
  const run = runCli(`audit --path "${testDir}" -f json -o "${testDir}"`, testDir);
  expect(run.exitCode).toBe(0);
  return JSON.parse(await readFile(join(testDir, 'audit-report.json'), 'utf-8'));
}

/** Every object in the report carrying `ruleId === rule` (coverage + candidates). */
function entries(report: any, rule: string): any[] {
  const found: any[] = [];
  const walk = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    if (node.ruleId === rule) found.push(node);
    for (const v of Object.values(node)) walk(v);
  };
  walk(report);
  return found;
}

describe('unproven-receiver fixtures', () => {
  const dirs: string[] = [];
  let unproven: any;
  let proven: any;

  beforeAll(async () => {
    unproven = await audit('unproven', dirs);
    proven = await audit('proven', dirs);
  });

  afterAll(() => {
    for (const d of dirs) try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('an unproven receiver is not a clean candidate, and the rule says it could not judge it', () => {
    const all = entries(unproven, 'sql-injection-risk');
    expect(all.filter((e) => e.disposition === 'clean')).toEqual([]);
    const coverage = all.find((e) => typeof e.state === 'string');
    expect(coverage?.state).toBe('incomplete');
    expect(coverage?.reason).toMatch(/not proven a database handle/);
    // …and the site is listed as a cannot-fire receiver for this rule.
    const byRule = JSON.stringify(unproven).match(/"sql-injection-risk":\{"count":(\d+),"causes":\{"unproven-receiver"/);
    expect(byRule?.[1]).toBe('1');
  });

  it('a proven receiver is reported as injected', () => {
    const violations: any[] = proven?.analyzerResults?.['data-access']?.violations ?? [];
    expect(violations.filter((v) => v.rule === 'sql-injection-risk').map((v) => v.line)).toEqual([4]);
    const candidates = entries(proven, 'sql-injection-risk').filter((e) => e.disposition);
    expect(candidates.map((c) => c.disposition)).toEqual(['injected']);
  });
});
