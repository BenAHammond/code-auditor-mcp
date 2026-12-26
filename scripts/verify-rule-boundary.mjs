#!/usr/bin/env node
/**
 * verify:rule-boundary — every rule's samples, with each rule's data input
 * (facts, prepared data, thresholds, edit scope) sent through JSON before its
 * analyze runs (CODE_AUDITOR_RULE_BOUNDARY=serialized, src/phase/analyzeRule.ts).
 * That is what a rule implementation in another language would receive, so a
 * fact that only works as a live JS object (a Map, a Set, a function) fails
 * here. Exits with vitest's status.
 */
import { spawnSync } from 'node:child_process';

const res = spawnSync(
  'npx',
  ['vitest', 'run', '--config', 'vitest.integration.config.ts', '--maxWorkers=1', '--minWorkers=1', 'src/__tests__/integration/rule-samples.test.ts'],
  { stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, CODE_AUDITOR_RULE_BOUNDARY: 'serialized' } },
);
process.exit(res.status ?? 1);
