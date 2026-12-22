/**
 * The rule contract: every finding tells the agent what to do. Each registered
 * rule's `invalid` samples run through the phase model, in memory; every
 * finding a sample raises must carry a suggestion (or a resolution whose
 * summary stands in for one, findingSuggestion.ts). A judgment rule, one whose
 * code can be right as it stands, also names the dismiss command.
 *
 * Samples that need a second input (a schema pair, a seeded index) raise no
 * finding on their own and are not judged here; the type (Finding requires a
 * remedy) and remedyOf cover their emitters. The floor below keeps the test
 * from passing vacuously if sample running breaks.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { runPhaseModelOverFiles } from '../phase/phaseModel.js';
import { findingSuggestion } from '../phase/findingSuggestion.js';
import { RULE_REGISTRY } from '../analyzers/ruleRegistry.js';
import type { Finding } from '../phase/types.js';

const ROOT = '/repo';

/** Rules whose code can be right as it stands: their fix must name the dismiss path. */
const JUDGMENT_RULES = [
  'solid/class-size',
  'solid/method-complexity',
  'dry/duplicate',
  'dry/similar-expression',
  'circular-dependency',
  'parameter-count',
  'switch-size',
];

/** A file path whose extension matches what the sample is written in. */
function pathFor(code: string, i: number): string {
  const t = code.trimStart();
  if (/^package \w+/m.test(code) && /\bfunc\b/.test(code)) return `${ROOT}/s${i}/sample.go`;
  if (/^[{[]/.test(t) && !/\bconst\b|\bfunction\b/.test(t)) return `${ROOT}/s${i}/sample.json`;
  if (/^[.#@a-z][^{(=;]*\{[^}]*:[^}]*;/is.test(t) && !/\b(const|let|function|import|class)\b/.test(t)) return `${ROOT}/s${i}/sample.css`;
  if (/<[A-Za-z][^>]*>/.test(code)) return `${ROOT}/s${i}/sample.tsx`;
  return `${ROOT}/s${i}/sample.ts`;
}

interface Outcome { rule: string; findings: Finding[] }

const outcomes: Outcome[] = [];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  let i = 0;
  for (const [rule, entry] of Object.entries(RULE_REGISTRY)) {
    const invalid = entry.samples?.invalid ?? [];
    for (const sample of invalid) {
      i++;
      const { findings } = await runPhaseModelOverFiles(
        [{ path: pathFor(sample.code, i), content: sample.code }],
        new Map(),
        { projectRoot: ROOT, enabledRules: new Set([rule]) },
      ).catch(() => ({ findings: [] as Finding[] }));
      outcomes.push({ rule, findings: findings.filter((f) => f.ruleId === rule) });
    }
  }
}, 120_000);

describe('every finding carries a fix', () => {
  it('runs enough samples to mean something', () => {
    const exercised = new Set(outcomes.filter((o) => o.findings.length > 0).map((o) => o.rule));
    expect(exercised.size).toBeGreaterThanOrEqual(30);
  });

  it('no sample finding has an empty fix', () => {
    const bare = outcomes.flatMap((o) => o.findings.filter((f) => !findingSuggestion(f)).map(() => o.rule));
    expect([...new Set(bare)].sort()).toEqual([]);
  });

  it('judgment rules name the dismiss path', () => {
    const missing: string[] = [];
    for (const o of outcomes) {
      if (!JUDGMENT_RULES.includes(o.rule)) continue;
      for (const f of o.findings) if (!/code-audit dismiss <fingerprint> --reason/.test(findingSuggestion(f) ?? '')) missing.push(o.rule);
    }
    expect([...new Set(missing)].sort()).toEqual([]);
  });
});
