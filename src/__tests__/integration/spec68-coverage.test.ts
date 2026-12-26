/**
 * Spec 68 §8 — derived coverage (guard 9).
 *
 * The five coverage states are a pure function of a rule's `needs` declaration
 * plus the run's findings and fact completeness — no registry, no status
 * machine, no per-rule `input` list. This pins that function, `deriveCoverage`,
 * against a synthetic rule set so each state's trigger is observable in
 * isolation, and — critically — so the two *seeded-defect* states a real
 * registry can never reach are exercised:
 *
 *   - `cannot-fire` is a structural defect: a rule declares a fact whose
 *     producer cannot serve the format the rule declares. The real `MIGRATED_RULES`
 *     cannot express this (the `Needs` mapped type rejects a mismatched
 *     (format, fact) pair at compile time), so a synthetic rule — cast past the
 *     type — is the only way to prove the runtime state is emitted rather than
 *     silently collapsing to `clean`.
 *   - `incomplete` is a partial-run defect: a declared fact is missing for one
 *     file. The in-process model produces it only on a per-file parse/producer
 *     failure; the §6 distributed runner produces it on a lost worker shard.
 *
 * `clean` means "could have fired" (Spec 62 Amendment B): it is asserted only
 * when every declared format is present, every declared fact is servable, and
 * every declared fact is complete — the rule genuinely produced nothing over a
 * complete input, not a false negative over a silently absent one.
 */

import { armFor } from '../../phase/languageCoverage.js';
import { describe, it, expect } from 'vitest';
import { deriveCoverage, presentFormatsOf } from '../../phase/coverage.js';
import { MIGRATED_RULES } from '../../phase/rules/registry.js';
import type { FactKind, RuleDefinition } from '../../phase/types.js';
import type { Format } from '../../facts/format.js';

/** A minimal synthetic rule. `analyze` is never called by coverage derivation. */
function rule(id: string, formats: Format[], facts: FactKind[]): RuleDefinition<any> {
  return {
    id,
    needs: { formats, facts },
    severity: 'high',
    message: 'synthetic',
    docs: 'synthetic rule for coverage conformance',
    thresholds: [],
    samples: [],
    analyze: async () => [],
  } as unknown as RuleDefinition<any>;
}

const finding = (ruleId: string) => ({
  ruleId,
  severity: 'high' as const,
  message: 'x',
  file: '/a.ts',
});

describe('Spec 68 §8 — deriveCoverage (guard 9)', () => {
  it('servability is per language arm: an unservable TS-arm fact does not block the Go arm', () => {
    // `import-specifiers` has no Go producer; on a Go-only tree the TS arm is
    // absent, so the Go arm alone decides and the rule could have fired.
    const r = {
      ...rule('per-arm', ['typescript', 'go'], ['import-specifiers', 'file-symbols']),
      needs: {
        formats: ['typescript', 'go'],
        facts: ['import-specifiers', 'file-symbols'],
        languages: {
          typescript: { reads: ['import-specifiers', 'file-symbols'] },
          go: { reads: ['file-symbols'] },
          lua: { unsupported: true },
        },
      },
    } as unknown as RuleDefinition<any>;
    const [cov] = deriveCoverage({ rules: [r], findings: [], presentFormats: new Set<Format>(['go']) });
    expect(cov.state).toBe('clean');
  });

  it('cannot-fire names each present arm that cannot be served', () => {
    const r = {
      ...rule('both-blocked', ['typescript', 'go'], ['lua-sql-calls']),
      needs: {
        formats: ['typescript', 'go'],
        facts: ['lua-sql-calls'],
        languages: {
          typescript: { reads: ['lua-sql-calls'] },
          go: { reads: ['lua-sql-calls'] },
          lua: { unsupported: true },
        },
      },
    } as unknown as RuleDefinition<any>;
    const [cov] = deriveCoverage({ rules: [r], findings: [], presentFormats: new Set<Format>(['typescript', 'go']) });
    expect(cov.state).toBe('cannot-fire');
    expect(cov.reason).toContain('typescript');
    expect(cov.reason).toContain('go');
  });

  it('fired: a rule with ≥1 finding reports fired with the count', () => {
    const r = rule('r1', ['typescript'], ['file-symbols']);
    const cov = deriveCoverage({
      rules: [r],
      findings: [finding('r1'), finding('r1')],
      presentFormats: new Set<Format>(['typescript']),
    });
    expect(cov).toEqual([{ ruleId: 'r1', analyzer: 'r1', state: 'fired', count: 2 }]);
  });

  it('notApplicable: a rule whose declared format is absent from the corpus', () => {
    const r = rule('go-only', ['go'], ['function-signals']);
    const cov = deriveCoverage({
      rules: [r],
      findings: [],
      presentFormats: new Set<Format>(['typescript']),
    });
    expect(cov[0].state).toBe('notApplicable');
    expect(cov[0].reason).toContain('go');
  });

  it('notApplicable: a rule not in the enabled set is a stated skip, not silence', () => {
    const r = rule('disabled', ['typescript'], ['file-symbols']);
    const cov = deriveCoverage({
      rules: [r],
      findings: [],
      presentFormats: new Set<Format>(['typescript']),
      enabledRules: new Set(['other']),
    });
    expect(cov[0].state).toBe('notApplicable');
    expect(cov[0].reason).toContain('not enabled');
  });

  it('cannot-fire: a declared fact with no producer for the declared format (seeded defect)', () => {
    // `file-symbols` has no `css` producer, and is not corpus-produced — a
    // rule declaring `css` + `file-symbols` can never evaluate a css file. The
    // real registry cannot express this; the synthetic rule casts past `Needs`.
    const r = rule('broken', ['css'], ['file-symbols']);
    const cov = deriveCoverage({
      rules: [r],
      findings: [],
      presentFormats: new Set<Format>(['css']),
    });
    expect(cov[0].state).toBe('cannot-fire');
    expect(cov[0].reason).toContain('file-symbols');
  });

  it('incomplete: a declared fact missing for ≥1 file reports incomplete, not clean', () => {
    const r = rule('partial', ['typescript'], ['file-symbols']);
    const cov = deriveCoverage({
      rules: [r],
      findings: [],
      presentFormats: new Set<Format>(['typescript']),
      incompleteFacts: new Map([['file-symbols', new Set(['/a.ts'])]]),
    });
    expect(cov[0].state).toBe('incomplete');
    expect(cov[0].reason).toContain('file-symbols');
  });

  it('fired with a file missing: still fired, and the reason says the count is a floor', () => {
    const r = rule('floor', ['typescript'], ['file-symbols']);
    const cov = deriveCoverage({
      rules: [r],
      findings: [finding('floor')],
      presentFormats: new Set<Format>(['typescript']),
      incompleteFacts: new Map([['file-symbols', new Set(['/a.ts'])]]),
    });
    expect(cov[0].state).toBe('fired');
    expect(cov[0].reason).toBe('fact "file-symbols" incomplete: /a.ts');
  });

  it('clean: complete input, every fact servable, no findings → could have fired', () => {
    const r = rule('clean', ['typescript'], ['file-symbols']);
    const cov = deriveCoverage({
      rules: [r],
      findings: [],
      presentFormats: new Set<Format>(['typescript']),
      incompleteFacts: new Map(),
    });
    expect(cov[0].state).toBe('clean');
  });

  it('precedence: fired beats notApplicable, incomplete beats clean', () => {
    // fired wins even when the declared format would otherwise be absent.
    const firedDespiteAbsent = deriveCoverage({
      rules: [rule('f', ['go'], ['function-signals'])],
      findings: [finding('f')],
      presentFormats: new Set<Format>(['typescript']),
    });
    expect(firedDespiteAbsent[0].state).toBe('fired');

    // incomplete wins over clean: the declared fact is servable and present,
    // but one file is missing, so the rule cannot assert "could have fired".
    const incompleteOverClean = deriveCoverage({
      rules: [rule('i', ['typescript'], ['file-symbols'])],
      findings: [],
      presentFormats: new Set<Format>(['typescript']),
      incompleteFacts: new Map([['file-symbols', new Set(['/a.ts'])]]),
    });
    expect(incompleteOverClean[0].state).toBe('incomplete');
  });

  it('groupOf resolves the analyzer label; defaults to the rule id', () => {
    const r = rule('named', ['typescript'], ['file-symbols']);
    const cov = deriveCoverage({
      rules: [r],
      findings: [],
      presentFormats: new Set<Format>(['typescript']),
      groupOf: () => 'solid',
    });
    expect(cov[0].analyzer).toBe('solid');
  });
});

// ── Raw-only files are not TypeScript (card the-coverage-panel-reads-clean-…) ──
// `formatFor` defaults any extension without its own branch to `typescript`, so
// a tree of only `.toml` / `.prisma` files used to mark TypeScript "present" and
// every TypeScript rule read `clean` over a tree that holds no TypeScript.
describe('presentFormatsOf — raw-only files declare no TypeScript', () => {
  it('a .toml/.prisma-only tree does not contain typescript', () => {
    const present = presentFormatsOf(['/p/Cargo.toml', '/p/prisma/schema.prisma']);
    expect(present.has('typescript')).toBe(false);
  });

  it('real TypeScript/JavaScript extensions still count as typescript', () => {
    for (const p of ['/a.ts', '/a.mts', '/a.cts', '/a.mjs', '/a.cjs']) {
      expect(presentFormatsOf([p]).has('typescript')).toBe(true);
    }
  });

  it('a Lua tree with extensionless dotfiles contains lua, not typescript (card typescript-rules-read-clean-over-a-tree-with-no-typescript)', () => {
    const tree = ['/a/Core.lua', '/a/UI/Nameplates.lua', '/a/.busted', '/a/.luacheckrc', '/a/.pkgmeta', '/a/Makefile', '/a/Mobster.toc'];
    const present = presentFormatsOf(tree);
    expect(present.has('lua')).toBe(true);
    expect(present.has('typescript')).toBe(false);
    const cov = deriveCoverage({ rules: MIGRATED_RULES, findings: [], presentFormats: present });
    for (const c of cov) {
      const r = MIGRATED_RULES.find((m) => m.id === c.ruleId)!;
      const tsOnly = (r.needs.formats as readonly Format[]).every((f) => f === 'typescript' || f === 'tsx' || f === 'javascript');
      if (!tsOnly) continue;
      // Never clean. A rule that declares Lua not covered yet says so; one
      // whose concept does not exist in Lua is not applicable.
      // A partial language a rule leaves out reads as unsupported (armFor).
      const luaUnsupported = r.needs.languages !== undefined && 'unsupported' in armFor(r.needs.languages, 'lua');
      expect(c.state).toBe(luaUnsupported ? 'unsupported' : 'notApplicable');
    }
  });

  it('every migrated rule reads not-applicable (none clean) over a raw-only tree', () => {
    const cov = deriveCoverage({
      rules: MIGRATED_RULES,
      findings: [],
      presentFormats: presentFormatsOf(['/p/Cargo.toml', '/p/prisma/schema.prisma']),
    });
    const tsRules = cov.filter((c) => {
      const r = MIGRATED_RULES.find((m) => m.id === c.ruleId)!;
      return (r.needs.formats as readonly Format[]).every((f) => f === 'typescript' || f === 'tsx' || f === 'javascript');
    });
    expect(tsRules.length).toBeGreaterThan(0);
    for (const c of tsRules) expect(c.state).toBe('notApplicable');
    expect(cov.filter((c) => c.state === 'clean')).toEqual([]);
  });
});
