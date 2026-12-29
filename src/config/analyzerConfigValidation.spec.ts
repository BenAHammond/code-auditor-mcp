/**
 * Directive B (item 1) — analyzer config is validated in full, not just by
 * namespace name.
 *
 * The valid shape at every depth comes from the config *types* via their runtime
 * embodiment `RUNTIME_DEFAULT_CONFIGS`; a key that does not exist at a path in
 * the default object throws (through `validateConfig` → `loadConfig`), named by
 * full dotted location and its live equivalent where one exists.
 */

import { describe, it, expect } from 'vitest';
import { validateConfig } from './configLoader.js';

describe('validateConfig — analyzerConfigs shape (full depth)', () => {
  it('rejects an unknown sub-key at any depth, named by full dotted location', () => {
    const errors = validateConfig({
      analyzerConfigs: {
        'data-access': { ormPatterns: ['drizzle-orm'] },
        solid: { ifElseChainThreshold: 4 },
      },
    } as any);

    expect(errors.some((e) => e.includes('analyzerConfigs["data-access"].ormPatterns'))).toBe(true);
    expect(errors.some((e) => e.includes('analyzerConfigs.solid.ifElseChainThreshold'))).toBe(true);
  });

  it('names the live key when an unknown sub-key was renamed, not removed', () => {
    const errors = validateConfig({
      analyzerConfigs: {
        solid: { classMethodThreshold: 10, interfaceMemberThreshold: 15 },
        'data-access': { performanceThresholds: { maxJoins: 5 } },
      },
    } as any);

    expect(
      errors.some((e) =>
        e.includes('analyzerConfigs.solid.classMethodThreshold is not recognised — the live key is "analyzerConfigs.solid.maxMethodsPerClass"'),
      ),
    ).toBe(true);
    expect(
      errors.some((e) =>
        e.includes('analyzerConfigs.solid.interfaceMemberThreshold is not recognised — the live key is "analyzerConfigs.solid.maxInterfaceMembers"'),
      ),
    ).toBe(true);
    expect(
      errors.some((e) =>
        e.includes(
          'analyzerConfigs["data-access"].performanceThresholds.maxJoins is not recognised — the live key is "analyzerConfigs["data-access"].performanceThresholds.joinedTableCount"',
        ),
      ),
    ).toBe(true);
  });

  it('rejects the removed skipTestFiles knob in every namespace, pointing at excludePaths', () => {
    // `skipTestFiles` switched a compiled-in test-path list on or off; test
    // files are now decided by the top-level `excludePaths` alone.
    const errors = validateConfig({
      analyzerConfigs: {
        solid: { skipTestFiles: false },
        'data-access': { skipTestFiles: true },
        schema: { skipTestFiles: false },
      },
    } as any);
    for (const loc of ['analyzerConfigs.solid.skipTestFiles', 'analyzerConfigs["data-access"].skipTestFiles', 'analyzerConfigs.schema.skipTestFiles']) {
      expect(errors.some((e) => e.startsWith(loc) && e.includes('"excludePaths"'))).toBe(true);
    }
  });

  it('rejects the DRY keys that never selected a rule, saying they have no effect', () => {
    // checkImports / checkStrings / checkExpressionSimilarity claimed to switch
    // DRY rules off, and ignoreComments / ignoreWhitespace to change
    // normalization; the pipeline read none of them.
    // Built apart from the call so the removed keys are not rejected at compile time.
    const config = {
      analyzerConfigs: {
        dry: { checkImports: false, checkStrings: false, checkExpressionSimilarity: false, ignoreComments: false, ignoreWhitespace: false },
      },
    };
    const errors = validateConfig(config);
    for (const key of ['checkImports', 'checkStrings', 'checkExpressionSimilarity', 'ignoreComments', 'ignoreWhitespace']) {
      expect(errors.some((e) => e.startsWith(`analyzerConfigs.dry.${key}`) && e.includes('has no effect'))).toBe(true);
    }
    expect(errors.find((e) => e.startsWith('analyzerConfigs.dry.checkStrings'))).toContain('code-audit dismiss');
  });

  it('rejects the removed secrets namespace, pointing at dismissal (not a removed key)', () => {
    // `secrets.checkHardcodedSecrets` was never read by the live rule; a rule is
    // switched off by `severityOverrides` alone.
    const errors = validateConfig({ analyzerConfigs: { secrets: { checkHardcodedSecrets: false } } } as any);
    const secrets = errors.find((e) => e.startsWith('analyzerConfigs.secrets'));
    expect(secrets).toContain('code-audit dismiss');
    // The advice must not name a config key that is itself rejected.
    expect(secrets).not.toContain('severityOverrides');
  });

  it('accepts a fully live nested config (no errors)', () => {
    const errors = validateConfig({
      analyzerConfigs: {
        solid: { maxMethodsPerClass: 10, maxInterfaceMembers: 40 },
        'data-access': { performanceThresholds: { joinedTableCount: 6 }, detection: { mode: 'provenance' } },
        'cross-domain': { schemaLifecycle: { txnTableMax: 8 } },
      },
    } as any);

    expect(errors).toEqual([]);
  });

  it('rejects a phantom namespace, naming the live namespace', () => {
    const errors = validateConfig({ analyzerConfigs: { component: { maxComponentComplexity: 5 } } } as any);
    expect(errors.some((e) => e.includes('analyzerConfigs.component is not recognised — the live namespace is "react"'))).toBe(true);
  });

  it('accepts dry.excludePatterns as an array of globs and rejects any other shape', () => {
    expect(validateConfig({ analyzerConfigs: { dry: { excludePatterns: ['**/b.ts', '{a,c}.ts'] } } } as any)).toEqual([]);
    for (const bad of [[1], ['']]) {
      const errors = validateConfig({ analyzerConfigs: { dry: { excludePatterns: bad } } } as any);
      expect(errors).toContain('analyzerConfigs.dry.excludePatterns must be an array of non-empty glob strings');
    }
    // A bare string is reported once, by the kind check every key gets.
    const bareString: Parameters<typeof validateConfig>[0] = JSON.parse('{"analyzerConfigs":{"dry":{"excludePatterns":"**/b.ts"}}}');
    expect(validateConfig(bareString))
      .toEqual([expect.stringContaining('analyzerConfigs.dry.excludePatterns must be a list')]);
  });
});

describe('opt-in sections are recognised without being defaults', () => {
  it('accepts cross-domain validatorBypass and coverage', () => {
    const errors = validateConfig({
      analyzerConfigs: {
        'cross-domain': {
          validatorBypass: { validators: ['Check'], minCorpus: 4, modeShare: 0.75, depth: 2 },
          coverage: { testGlobs: ['**/*_test.go'], topRiskDecile: 0.2 },
        },
      },
    } as never);
    expect(errors).toEqual([]);
  });

  it('still rejects a typo inside an opt-in section', () => {
    const errors = validateConfig({
      analyzerConfigs: { 'cross-domain': { validatorBypass: { validatorz: ['Check'] } } },
    } as never);
    expect(errors.join('\n')).toMatch(/validatorBypass.*validatorz|validatorz/);
  });
});
