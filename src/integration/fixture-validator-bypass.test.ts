/**
 * no-validator-reachable on a plain `code-audit audit` (TypeScript): the call
 * graph is built from the run itself, so a writer that skips the validator its
 * peers call is reported without an index sync.
 *
 * Fixture (tests/fixtures/validator-bypass): src/widgets/write.ts has five
 * writers of `widgets`; createA..createD call validate(), createE does not.
 * The config names `validate` as the validator, minCorpus 4, modeShare 0.75.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, readFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execSync } from 'node:child_process';
import { runCli } from '../cli-integration.spec';

describe('validator-bypass fixture', () => {
  let testDir: string;
  let report: any;

  beforeAll(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'ca-vbypass-'));
    const fixtureDir = join(__dirname, '..', '..', 'tests', 'fixtures', 'validator-bypass');
    execSync(`cp -r "${fixtureDir}/." "${testDir}/"`, { encoding: 'utf-8' });
    const run = runCli(`audit --path "${testDir}" -f json -o "${testDir}"`, testDir);
    expect(run.exitCode).toBe(0);
    report = JSON.parse(await readFile(join(testDir, 'audit-report.json'), 'utf-8'));
  });

  afterAll(() => {
    try { rmSync(testDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  /** The findings of one rule, as `function@line`. */
  function sites(ruleId: string): string[] {
    const violations: any[] = report?.analyzerResults?.['cross-domain']?.violations ?? [];
    return violations.filter((v) => v.rule === ruleId).map((v) => `${v.symbol ?? ''}@${v.line}`);
  }

  /** A rule's coverage entry anywhere in the report. */
  function coverageOf(ruleId: string): any {
    const found: any[] = [];
    const walk = (node: any): void => {
      if (!node || typeof node !== 'object') return;
      if (node.ruleId === ruleId && typeof node.state === 'string') found.push(node);
      for (const v of Object.values(node)) walk(v);
    };
    walk(report);
    return found[0];
  }

  it('reports the one writer that does not reach the validator', () => {
    expect(sites('cross-domain/no-validator-reachable')).toEqual(['createE@31']);
  });

  it('the rule fired on a complete call graph', () => {
    const cov = coverageOf('cross-domain/no-validator-reachable');
    expect(cov?.state).toBe('fired');
    expect(cov?.reason).toBeUndefined();
  });

  // The fixture has no test file: reach from tests cannot be judged, so the
  // rule reports nothing and says why, rather than flagging every function.
  it('uncovered-risk says why it could not judge reach, instead of flagging every function', () => {
    expect(sites('cross-domain/uncovered-risk')).toEqual([]);
    const cov = coverageOf('cross-domain/uncovered-risk');
    if (cov) {
      expect(cov.state).not.toBe('clean');
      if (cov.state === 'incomplete') expect(cov.reason).toMatch(/test-functions/);
    }
  });
});
