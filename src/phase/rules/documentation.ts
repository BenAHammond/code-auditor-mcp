/**
 * Spec 68 §3.2 — the documentation rules, migrated to `analyze(ctx)`.
 *
 * These five rules (`function-documentation`, `parameter-documentation`,
 * `return-documentation`, `class-documentation`, `method-documentation`) were
 * the per-file AST checks inside `UniversalDocumentationAnalyzer`; now they read
 * the `file-symbols` fact and do pure comparison over plain data. The tree died
 * with the file — the producer pre-computed the two skip signals a rule cannot
 * derive from symbol fields (`isAnonymousOrCallback`, `isNonPublic`) where the
 * parent chain and method node still existed.
 *
 * `file-documentation` is *not* here: it is a file-level rule (see
 * fileDocumentation.ts).
 *
 * Each rule is a binding: its id, severity, needs and config. The judgments
 * are pure functions in src/core/documentation.ts over language-neutral facts
 * (`file-symbols`, `declaration-docs`, `exported-values`); which language's
 * items a rule sees is decided by its declared needs (a fact reaches a rule
 * only from the languages whose arm reads it), never by a test in the body.
 *
 * Config resolution mirrors the legacy analyzer's `{...DEFAULT, ...config}`
 * merge, but the defaults are re-declared here (the legacy class is deleted in
 * §15, and the rule must not reach across the phase boundary to import it). The
 * §10 bridge (`resolvePhaseThresholds`) already merges the same default into
 * `ctx.thresholds`, so the merge is idempotent in production and load-bearing
 * only for the parity test, which passes raw config to both sides.
 *
 * The three rules read only their tuning thresholds; §10 removed the
 * `requireParamDocs` / `requireReturnDocs` opt-in gates — these rules now fire
 * unconditionally, so the two booleans are gone from this config surface.
 */

import { idiomFor, optionalIdiomFor } from '../idioms.js';
import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, ThresholdValues } from '../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { DOCUMENTATION_EXEMPT_PATTERNS } from '../../config/defaults.js';
import {
  isExempt,
  undocumentedFunctions,
  missingParameterDocs,
  missingReturnDocs,
  undocumentedTypes,
  undocumentedValues,
  undocumentedMethods,
  type DocumentationConfig,
  type DocIssue,
} from '../../core/documentation.js';

export { isExempt };

/** Functions and methods: TypeScript symbols carry their own doc; Go symbols
 *  carry it too, and Go declarations add the comment-form convention. */
const SYMBOL_DOC_NEEDS = declareNeeds({
  typescript: { reads: ['file-symbols'] },
  go: { reads: ['file-symbols', 'declaration-docs'] },
  lua: { unsupported: true },
});

/** Types: TypeScript classes from symbols; Go types of every kind (structs,
 *  interfaces, named types) from declarations, which carry go/doc's comment
 *  attachment, so Go class symbols do not reach this rule. */
const TYPE_DOC_NEEDS = declareNeeds({
  typescript: { reads: ['file-symbols'] },
  go: { reads: ['declaration-docs'] },
  lua: { unsupported: true },
});

/** `@param` / `@returns` tags: Go documents a symbol with one comment and no
 *  tags, so the tag rules do not apply to it. */
const DOC_TAG_NEEDS = declareNeeds({
  typescript: { reads: ['file-symbols'] },
  go: { inapplicable: 'jsdoc-tag' },
  lua: { unsupported: true },
});

/** Exported values: TypeScript reads its exported non-function values; Go reads
 *  its var/const declarations with go/doc's comment attachment. */
const VALUE_DOC_NEEDS = declareNeeds({
  typescript: { reads: ['exported-values'] },
  go: { reads: ['declaration-docs'] },
  lua: { unsupported: true },
});

/**
 * The documentation defaults, re-declared from
 * `DEFAULT_DOCUMENTATION_CONFIG` (UniversalDocumentationAnalyzer.ts). The full
 * object carries fields these rules do not read (`requireFileDocs`,
 * `fileHeaders`, `headerSkipGlobs`, `checkExportedOnly`, `minDescriptionLength`);
 * only the finding-relevant subset is reproduced, with the `exemptPatterns`
 * list verbatim so the file-level skip matches the legacy analyzer exactly.
 */
const DOCUMENTATION_DEFAULTS: DocumentationConfig = {
  requireFunctionDocs: true,
  requireClassDocs: true,
  scope: 'public',
  docsMinLines: 5,
  exemptPatterns: DOCUMENTATION_EXEMPT_PATTERNS,
};

/** Merge the (default-merged) thresholds onto the documentation defaults. */
function resolveConfig(t: ThresholdValues, projectRoot: string): DocumentationConfig {
  const merged = { ...DOCUMENTATION_DEFAULTS, ...(t as Record<string, unknown>) } as DocumentationConfig;
  return {
    ...merged,
    projectRoot,
    scope: merged.scope ?? 'public',
    docsMinLines: typeof merged.docsMinLines === 'number' ? merged.docsMinLines : 5,
  };
}

const META = RULE_REGISTRY;

/** Each documentation rule's severity. The `ruleId:`/`severity:` literals are
 *  what the severity-ledger conformance scan pairs; all six ship at `high`. */
const DOC_RULES = {
  'function-documentation': { ruleId: 'function-documentation', severity: 'high' },
  'parameter-documentation': { ruleId: 'parameter-documentation', severity: 'high' },
  'return-documentation': { ruleId: 'return-documentation', severity: 'high' },
  'class-documentation': { ruleId: 'class-documentation', severity: 'high' },
  'method-documentation': { ruleId: 'method-documentation', severity: 'high' },
  'value-documentation': { ruleId: 'value-documentation', severity: 'high' },
} as const;

/** The way out for a declaration whose name already tells a caller everything. */
const DOC_DISMISS =
  ' If its name already tells a caller everything they need, dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).';

/** The language's remedy for an issue: what to write and in which form (src/languages/idioms.ts). */
function remedyFor(issue: DocIssue): string | null {
  if (issue.missing) return idiomFor(issue.file, 'missingDoc')(issue.missing);
  if (issue.missingTags) return idiomFor(issue.file, 'missingTags')(issue.missingTags);
  if (issue.misformed) return idiomFor(issue.file, 'misformedDoc')(issue.misformed);
  return null;
}

/**
 * The fix for an issue: the language's remedy, for a missing doc the comment
 * to insert above the declaration, and the way out for a self-explanatory name.
 */
function suggestionFor(issue: DocIssue, remedy: string | null): string {
  const skeleton = issue.missing ? optionalIdiomFor(issue.file, 'docSkeleton')?.(issue.missing.name) : undefined;
  const insert = skeleton ? ` Insert above line ${issue.line}: \`${skeleton}\`.` : '';
  return `${remedy ?? 'Document it.'}${insert}${DOC_DISMISS}`;
}

/**
 * The issues as findings of one rule, at its severity. The message states the
 * problem and the language's remedy; the suggestion is the fix to apply, with
 * the comment to insert and the dismiss path, so the hook's fix field is never
 * empty.
 *
 * @param rule - The rule and its severity.
 * @param issues - The rule's issues.
 * @returns One finding per issue.
 */
function findings(rule: (typeof DOC_RULES)[keyof typeof DOC_RULES], issues: readonly DocIssue[]): Finding[] {
  return issues.map((issue) => {
    const { missing: _missing, missingTags: _tags, misformed: _misformed, ...i } = issue;
    const remedy = remedyFor(issue);
    return {
      ruleId: rule.ruleId,
      severity: rule.severity,
      ...i,
      message: remedy ? `${i.message}. ${remedy}` : i.message,
      suggestion: suggestionFor(issue, remedy),
    };
  });
}

/** A rule's registry metadata, spread into its definition. */
function meta(id: keyof typeof META) {
  const m = META[id];
  return { message: m.message, docs: m.docs, thresholds: m.thresholds, samples: m.samples };
}

const functionDocumentation: RuleDefinition<typeof SYMBOL_DOC_NEEDS> = {
  id: 'function-documentation', analyzer: 'documentation', needs: SYMBOL_DOC_NEEDS, severity: 'high',
  ...meta('function-documentation'),
  analyze: (ctx) => findings(DOC_RULES['function-documentation'],
    undocumentedFunctions(ctx.facts['file-symbols'], ctx.facts['declaration-docs'] ?? [], resolveConfig(ctx.thresholds, ctx.projectRoot))),
};

const parameterDocumentation: RuleDefinition<typeof DOC_TAG_NEEDS> = {
  id: 'parameter-documentation', analyzer: 'documentation', needs: DOC_TAG_NEEDS, severity: 'high',
  ...meta('parameter-documentation'),
  analyze: (ctx) => findings(DOC_RULES['parameter-documentation'], missingParameterDocs(ctx.facts['file-symbols'], resolveConfig(ctx.thresholds, ctx.projectRoot))),
};

const returnDocumentation: RuleDefinition<typeof DOC_TAG_NEEDS> = {
  id: 'return-documentation', analyzer: 'documentation', needs: DOC_TAG_NEEDS, severity: 'high',
  ...meta('return-documentation'),
  analyze: (ctx) => findings(DOC_RULES['return-documentation'], missingReturnDocs(ctx.facts['file-symbols'], resolveConfig(ctx.thresholds, ctx.projectRoot))),
};

const classDocumentation: RuleDefinition<typeof TYPE_DOC_NEEDS> = {
  id: 'class-documentation', analyzer: 'documentation', needs: TYPE_DOC_NEEDS, severity: 'high',
  ...meta('class-documentation'),
  analyze: (ctx) => findings(DOC_RULES['class-documentation'],
    undocumentedTypes(ctx.facts['file-symbols'] ?? [], ctx.facts['declaration-docs'] ?? [], resolveConfig(ctx.thresholds, ctx.projectRoot))),
};

const valueDocumentation: RuleDefinition<typeof VALUE_DOC_NEEDS> = {
  id: 'value-documentation', analyzer: 'documentation', needs: VALUE_DOC_NEEDS, severity: 'high',
  ...meta('value-documentation'),
  analyze: (ctx) => findings(DOC_RULES['value-documentation'],
    undocumentedValues(ctx.facts['exported-values'] ?? [], ctx.facts['declaration-docs'] ?? [], resolveConfig(ctx.thresholds, ctx.projectRoot))),
};

const methodDocumentation: RuleDefinition<typeof SYMBOL_DOC_NEEDS> = {
  id: 'method-documentation', analyzer: 'documentation', needs: SYMBOL_DOC_NEEDS, severity: 'high',
  ...meta('method-documentation'),
  analyze: (ctx) => findings(DOC_RULES['method-documentation'],
    undocumentedMethods(ctx.facts['file-symbols'], ctx.facts['declaration-docs'] ?? [], resolveConfig(ctx.thresholds, ctx.projectRoot),
      (file) => optionalIdiomFor(file, 'interfaceDocumentedMethods'))),
};

/** The six documentation rules, in registry order. */
export const documentationRules = [
  functionDocumentation,
  parameterDocumentation,
  returnDocumentation,
  classDocumentation,
  methodDocumentation,
  valueDocumentation,
] as const;
