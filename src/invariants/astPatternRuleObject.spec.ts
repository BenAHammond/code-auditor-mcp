/**
 * ast-pattern with an ast-grep rule object. A code snippet such as `Set<$T>`
 * parses as an expression, so it cannot match a type in a property signature;
 * a rule object (`{ rule: { kind, regex } }`) names the node kind directly.
 * The facts-are-json invariant relies on this to keep src/facts plain data.
 */
import { describe, it, expect } from 'vitest';
import { validateRulesConfig } from './ruleValidator.js';
import { checkRules } from './ruleEngine.js';
import type { AstPatternRule } from './types.js';

const PROJECT = '/proj';
const FACT_FILE = 'src/facts/a.ts';
const NON_JSON = { rule: { kind: 'type_identifier', regex: '^(Map|Set|ReadonlyMap|ReadonlySet|Date)$' } };

/** The lines an ast-pattern rule reports in one in-memory file. */
async function reportedLines(pattern: AstPatternRule['pattern'], source: string): Promise<number[]> {
  const rule: AstPatternRule = { id: 'facts-are-json', kind: 'ast-pattern', severity: 'critical', pattern };
  const result = await checkRules({
    rules: [rule],
    files: [FACT_FILE],
    projectDir: PROJECT,
    readSource: (file) => (file.endsWith(FACT_FILE) ? source : undefined),
  });
  return result.violations.map((v) => v.line ?? 0);
}

describe('ast-pattern: ast-grep rule objects', () => {
  it('matches a type name in every type position, and nothing else', async () => {
    const source = [
      'export interface A {',
      '  lines: ReadonlySet<number>;',
      '  byFile?: Map<string, number>;',
      '  at: Date;',
      '  plain: Record<string, number>;',
      '  list: readonly number[];',
      '  setName: string;',
      '}',
      "export type T = ReadonlySet<number> | 'whole';",
    ].join('\n');
    expect(await reportedLines(NON_JSON, source)).toEqual([2, 3, 4, 9]);
  });

  it('the same types written as a code snippet match nothing in a property signature', async () => {
    expect(await reportedLines('ReadonlySet<$T>', 'export interface A {\n  lines: ReadonlySet<number>;\n}')).toEqual([]);
  });

  it('the validator accepts a rule object', () => {
    expect(validateRulesConfig({ rules: [{ id: 'r1', kind: 'ast-pattern', severity: 'critical', pattern: NON_JSON }] })).toHaveLength(0);
  });

  it('the validator rejects a rule object with an empty rule, naming what it needs', () => {
    const errors = validateRulesConfig({ rules: [{ id: 'r1', kind: 'ast-pattern', severity: 'critical', pattern: { rule: {} } }] });
    expect(errors.some((e) => e.message.includes('rule object'))).toBe(true);
  });

  it('the validator still rejects an empty snippet', () => {
    const errors = validateRulesConfig({ rules: [{ id: 'r1', kind: 'ast-pattern', severity: 'critical', pattern: '' }] });
    expect(errors.some((e) => e.message.includes('pattern'))).toBe(true);
  });
});
