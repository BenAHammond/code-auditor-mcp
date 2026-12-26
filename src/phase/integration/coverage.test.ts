/**
 * Coverage of a language a rule declares it does not cover yet: such a rule is
 * `unsupported` (not `notApplicable`, which means the concept does not exist),
 * an analyzer none of whose rules examined a present file did not run, and the
 * language's files were examined by only part of the rule set. Pure: the real
 * rule declarations over in-memory format sets, no files.
 */
import { armFor } from '../languageCoverage.js';
import { describe, it, expect } from 'vitest';
import { deriveCoverage, analyzersNotRunForLanguage, languagesPartlyCovered } from '../coverage.js';
import { MIGRATED_RULES, RULE_ANALYZER } from '../rules/registry.js';
import type { Format } from '../../facts/format.js';

const coverageOf = (formats: Format[]) => deriveCoverage({
  rules: MIGRATED_RULES,
  findings: [],
  presentFormats: new Set(formats),
  groupOf: (ruleId) => RULE_ANALYZER.get(ruleId) ?? ruleId,
});
const stateOf = (formats: Format[], ruleId: string) => coverageOf(formats).find((c) => c.ruleId === ruleId);

describe('a language every documentation rule leaves unsupported', () => {
  it('reports function-documentation unsupported on a Lua-only run, naming Lua', () => {
    const c = stateOf(['lua'], 'function-documentation');
    expect(c?.state).toBe('unsupported');
    expect(c?.uncoveredLanguages).toEqual(['lua']);
    expect(c?.reason).toContain('lua');
  });

  it('reports the documentation analyzer as not run for Lua', () => {
    const notRun = analyzersNotRunForLanguage(coverageOf(['lua']));
    expect(notRun.get('documentation')).toMatch(/no rule in documentation covers lua yet/);
  });

  it('does not mark an analyzer not-run when a covered language is present too', () => {
    const mixed = stateOf(['typescript', 'lua'], 'function-documentation');
    expect(mixed?.state).toBe('clean');
    expect(mixed?.uncoveredLanguages).toEqual(['lua']);
    expect(stateOf(['typescript'], 'function-documentation')?.uncoveredLanguages).toBeUndefined();
    expect(analyzersNotRunForLanguage(coverageOf(['typescript', 'lua'])).has('documentation')).toBe(false);
  });
});

describe('inapplicable is not unsupported', () => {
  it('a Go-only run leaves no analyzer not-run for an unsupported language', () => {
    for (const c of coverageOf(['go'])) expect(c.state).not.toBe('unsupported');
    expect(analyzersNotRunForLanguage(coverageOf(['go'])).size).toBe(0);
  });

  it('only a language with an unsupported arm is partly covered; TypeScript and Go are never', () => {
    const partly = languagesPartlyCovered(MIGRATED_RULES);
    expect(partly.has('lua')).toBe(true);
    expect(partly.has('typescript')).toBe(false);
    expect(partly.has('go')).toBe(false);
  });

  it('a disabled rule does not make its language partly covered', () => {
    // A partial language a rule leaves out reads as unsupported (armFor).
    const luaUnsupported = MIGRATED_RULES.filter((r) => r.needs.languages !== undefined && 'unsupported' in armFor(r.needs.languages, 'lua'));
    const enabledOnlyCovering = new Set(MIGRATED_RULES.filter((r) => !luaUnsupported.includes(r)).map((r) => r.id));
    expect(languagesPartlyCovered(MIGRATED_RULES, enabledOnlyCovering).has('lua')).toBe(false);
  });
});
