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
 * Config is `{...DEFAULT_DOCUMENTATION_CONFIG, ...thresholds}`. The phase
 * threshold bridge (`resolvePhaseThresholds`) already merges the same default
 * into `ctx.thresholds`, so in production the merge only matters when a caller
 * passes raw config.
 *
 * The three rules read only their tuning thresholds; §10 removed the
 * `requireParamDocs` / `requireReturnDocs` opt-in gates — these rules now fire
 * unconditionally, so the two booleans are gone from this config surface.
 */

import { idiomFor, optionalIdiomFor } from '../idioms.js';
import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, ThresholdValues } from '../types.js';
import { registryFields } from '../../analyzers/ruleRegistry.js';
import { DEFAULT_DOCUMENTATION_CONFIG } from '../../config/defaults.js';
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
import { DISMISS_WITH_REASON } from '../../core/remedies.js';

export { isExempt };

/** Functions and methods: TypeScript symbols carry their own doc; Go symbols
 *  carry it too, and Go declarations add the comment-form convention. */
const SYMBOL_DOC_NEEDS = declareNeeds({
  typescript: { reads: ['file-symbols'] },
  go: { reads: ['file-symbols', 'declaration-docs'] },
});

/** Types: TypeScript classes from symbols; Go types of every kind (structs,
 *  interfaces, named types) from declarations, which carry go/doc's comment
 *  attachment, so Go class symbols do not reach this rule. */
const TYPE_DOC_NEEDS = declareNeeds({
  // Classes from file-symbols; interfaces, type aliases and enums from declaration-docs.
  typescript: { reads: ['file-symbols', 'declaration-docs'] },
  go: { reads: ['declaration-docs'] },
});

/** `@param` / `@returns` tags: Go documents a symbol with one comment and no
 *  tags, so the tag rules do not apply to it. */
const DOC_TAG_NEEDS = declareNeeds({
  typescript: { reads: ['file-symbols'] },
  go: { inapplicable: 'jsdoc-tag' },
});

/** Exported values: TypeScript reads its exported non-function values; Go reads
 *  its var/const declarations with go/doc's comment attachment. */
const VALUE_DOC_NEEDS = declareNeeds({
  typescript: { reads: ['exported-values'] },
  go: { reads: ['declaration-docs'] },
});

/** The fields of the shared documentation defaults these rules read. */
const DOCUMENTATION_DEFAULTS: DocumentationConfig = {
  requireFunctionDocs: DEFAULT_DOCUMENTATION_CONFIG.requireFunctionDocs,
  requireClassDocs: DEFAULT_DOCUMENTATION_CONFIG.requireClassDocs,
  scope: DEFAULT_DOCUMENTATION_CONFIG.scope,
  docsMinLines: DEFAULT_DOCUMENTATION_CONFIG.docsMinLines,
  exemptPatterns: [...DEFAULT_DOCUMENTATION_CONFIG.exemptPatterns],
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
  ` If its name already tells a caller everything they need, ${DISMISS_WITH_REASON}`;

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
  // A comment that says nothing is replaced, or following the fix leaves two comments.
  const where = issue.missing?.emptyDoc ? `Replace the comment above line ${issue.line} with` : `Insert above line ${issue.line}`;
  const insert = skeleton ? ` ${where}: \`${skeleton}\`.` : '';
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

const functionDocumentation: RuleDefinition<typeof SYMBOL_DOC_NEEDS> = {
  id: 'function-documentation', analyzer: 'documentation', needs: SYMBOL_DOC_NEEDS, severity: 'high',
  disabledBy: 'requireFunctionDocs',
  ...registryFields('function-documentation'),
  analyze: (ctx) => findings(DOC_RULES['function-documentation'],
    undocumentedFunctions(ctx.facts['file-symbols'], ctx.facts['declaration-docs'] ?? [], resolveConfig(ctx.thresholds, ctx.projectRoot))),
};

const parameterDocumentation: RuleDefinition<typeof DOC_TAG_NEEDS> = {
  id: 'parameter-documentation', analyzer: 'documentation', needs: DOC_TAG_NEEDS, severity: 'high',
  ...registryFields('parameter-documentation'),
  analyze: (ctx) => findings(DOC_RULES['parameter-documentation'], missingParameterDocs(ctx.facts['file-symbols'], resolveConfig(ctx.thresholds, ctx.projectRoot))),
};

const returnDocumentation: RuleDefinition<typeof DOC_TAG_NEEDS> = {
  id: 'return-documentation', analyzer: 'documentation', needs: DOC_TAG_NEEDS, severity: 'high',
  ...registryFields('return-documentation'),
  analyze: (ctx) => findings(DOC_RULES['return-documentation'], missingReturnDocs(ctx.facts['file-symbols'], resolveConfig(ctx.thresholds, ctx.projectRoot))),
};

const classDocumentation: RuleDefinition<typeof TYPE_DOC_NEEDS> = {
  id: 'class-documentation', analyzer: 'documentation', needs: TYPE_DOC_NEEDS, severity: 'high',
  disabledBy: 'requireClassDocs',
  ...registryFields('class-documentation'),
  analyze: (ctx) => findings(DOC_RULES['class-documentation'],
    undocumentedTypes(ctx.facts['file-symbols'] ?? [], ctx.facts['declaration-docs'] ?? [], resolveConfig(ctx.thresholds, ctx.projectRoot))),
};

const valueDocumentation: RuleDefinition<typeof VALUE_DOC_NEEDS> = {
  id: 'value-documentation', analyzer: 'documentation', needs: VALUE_DOC_NEEDS, severity: 'high',
  ...registryFields('value-documentation'),
  analyze: (ctx) => findings(DOC_RULES['value-documentation'],
    undocumentedValues(ctx.facts['exported-values'] ?? [], ctx.facts['declaration-docs'] ?? [], resolveConfig(ctx.thresholds, ctx.projectRoot))),
};

const methodDocumentation: RuleDefinition<typeof SYMBOL_DOC_NEEDS> = {
  id: 'method-documentation', analyzer: 'documentation', needs: SYMBOL_DOC_NEEDS, severity: 'high',
  // Methods follow the function switch (core/documentation undocumentedMethods).
  disabledBy: 'requireFunctionDocs',
  ...registryFields('method-documentation'),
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
