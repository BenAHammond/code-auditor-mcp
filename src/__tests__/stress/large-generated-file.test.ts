/**
 * A very large generated file is read whole. Its tens of thousands of string
 * literals were appended to the fact as call arguments (`push(...items)`), which
 * overflows the call stack: the producer read as having thrown, the file's
 * `string-literals` fact went incomplete, and a secret in it went unreported.
 *
 * Stress suite (`pnpm run test:stress`, opt-in): parsing this file takes ~2.6 GB
 * of memory, so it is not in the default suites. appendAll.spec.ts guards the
 * same regression cheaply.
 */

import { beforeAll, describe, expect, it } from 'vitest';
import { initializeLanguages, initParsers } from '../../languages/index.js';
import { runPhaseModelOverFiles } from '../../phase/phaseModel.js';
import { resolvePhaseThresholds } from '../../phase/config.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** A live-format Stripe key, assembled so no credential-shaped text sits in
 *  the source (the same value `secrets.spec.ts` uses). */
const STRIPE = ['sk', 'live', '51HxQ2eZvKYlo2C0aBcDeFgHi'].join('_');

describe('hardcoded-secret — a very large generated file', () => {
  it('is still read whole: its literals do not overflow the fact build', async () => {
    // 700k literals (past the spread limit of a 4 MB worker stack): appending them as call arguments (`push(...items)`)
    // overflowed the stack, the producer read as thrown, and the secret
    // beside them went unreported with the file's facts marked incomplete.
    const table = Array.from({ length: 700_000 }, (_, i) => `'v${i}'`).join(',');
    const result = await runPhaseModelOverFiles(
      [{ path: 'client.generated.ts', content: `export const table = [${table}];\nconst stripeClient = '${STRIPE}';\n` }],
      resolvePhaseThresholds({}),
      { projectRoot: '/tmp/codeauditor-fixture', enabledRules: new Set(['hardcoded-secret']) },
    );
    expect(result.incompleteFacts.size).toBe(0);
    expect(result.findings.filter((f) => f.ruleId === 'hardcoded-secret')).toHaveLength(1);
  }, 120_000);
});

