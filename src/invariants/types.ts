/**
 * Invariant rule type definitions for Spec 05
 */

/**
 * The severity an invariant rule may declare. Invariants always gate, so only
 * the blocking levels are allowed.
 */
export type RuleSeverity = 'critical' | 'severe' | 'high';
/**
 * The seven kinds of invariant rule a project can declare in
 * `.codeauditor.json`; each kind has its own rule interface below.
 */
export type RuleKind = 'import-ban' | 'call-constraint' | 'module-boundary' | 'naming' | 'ast-pattern' | 'style-mechanism' | 'no-raw-values';

/** Base fields shared by all rule kinds */
export interface RuleBase {
  id: string;
  kind: RuleKind;
  severity: RuleSeverity;
  message?: string;
}

/** import-ban: prevent importing a given module (glob) from any file,
 *  unless the importing file matches an `except` path glob. */
export interface ImportBanRule extends RuleBase {
  kind: 'import-ban';
  module: string;
  except?: string[];
  /** Judge only files of this language's module system (`typescript` covers .ts, .tsx,
   *  .js and .jsx): a module name two languages share (`path`) names different modules. */
  language?: ImportBanLanguage;
}

/** The module systems an import-ban can be scoped to: each language adapter's name. */
export const IMPORT_BAN_LANGUAGES = ['typescript', 'go', 'lua'] as const;
/** One of {@link IMPORT_BAN_LANGUAGES}. */
export type ImportBanLanguage = typeof IMPORT_BAN_LANGUAGES[number];

/** call-constraint: allow or deny callers of a function.
 *  Exactly one of allowFrom / denyFrom must be specified. */
export interface CallConstraintRule extends RuleBase {
  kind: 'call-constraint';
  callee: string;          // function name, optionally 'path/glob#name'
  allowFrom?: string[];    // only callers matching these path globs are allowed
  denyFrom?: string[];     // callers matching these path globs are denied
}

/** module-boundary: files matching `from` may not import from files matching `to`. */
export interface ModuleBoundaryRule extends RuleBase {
  kind: 'module-boundary';
  from: string;
  to: string;
}

/** The export kinds naming conventions are mined per, and naming rules can be scoped to. */
export const EXPORT_KINDS = ['react-component', 'hook', 'function'] as const;
/** One of {@link EXPORT_KINDS}. */
export type ExportKind = typeof EXPORT_KINDS[number];

/** naming: exported symbols in files matching `path` must match the `exports` regex. */
export interface NamingRule extends RuleBase {
  kind: 'naming';
  path: string;
  exports: string;  // regex pattern
  /** Judge only exports of these kinds (the miner's: react-component, hook, function); absent = every export. */
  exportKinds?: ExportKind[];
}

/** An ast-grep rule object, for what a code snippet cannot express (a node
 *  kind plus a regex on its text, e.g. a type name in any type position). */
export interface AstGrepRuleObject {
  rule: Record<string, unknown>;
  constraints?: Record<string, unknown>;
}

/** ast-pattern: match AST nodes using @ast-grep/napi pattern syntax.
 *  Optionally restrict to files matching `path` and/or a specific `language`. */
export interface AstPatternRule extends RuleBase {
  kind: 'ast-pattern';
  /** An ast-grep code pattern (`new Function($$$)`), or an ast-grep rule object. */
  pattern: string | AstGrepRuleObject;
  language?: 'typescript' | 'javascript';
  path?: string;
}

/** style-mechanism: enforce that style declarations in matching files
 *  only use allowed mechanisms (e.g. tailwind, css-modules). */
export interface StyleMechanismRule extends RuleBase {
  kind: 'style-mechanism';
  /** Allowed style mechanisms (e.g. ['tailwind', 'css']). */
  allow: string[];
  /** Optional path glob to restrict which files this applies to. */
  path?: string;
}

/** no-raw-values: enforce that designated properties reference a design token.
 *  A declaration whose normalized_value is not in allowValues AND has no token_ref
 *  is a violation. */
export interface NoRawValuesRule extends RuleBase {
  kind: 'no-raw-values';
  /** CSS properties to check (e.g. ['color', 'background-color']). */
  properties: string[];
  /** Values that are always allowed even without a token ref (e.g. ['inherit', 'transparent']). */
  allowValues?: string[];
  /** Optional path glob to restrict which files this applies to. */
  path?: string;
}

/** Discriminated union of all rule kinds */
export type InvariantRule = ImportBanRule | CallConstraintRule | ModuleBoundaryRule | NamingRule | AstPatternRule | StyleMechanismRule | NoRawValuesRule;

/** The rules array from .codeauditor.json */
export interface RulesConfig {
  $schema?: string;
  rules: InvariantRule[];
}

/** A violation produced by the invariant rules engine */
export interface RuleViolation {
  ruleId: string;
  kind: RuleKind;
  severity: RuleSeverity;
  message: string;
  file: string;
  line?: number;
  column?: number;
  symbol?: string;
  /** The import specifier that triggered the violation (for import-ban / module-boundary) */
  importSpecifier?: string;
  /** The callee that triggered the violation (for call-constraint) */
  callee?: string;
  /** The caller that triggered the violation (for call-constraint) */
  caller?: string;
}

/** Result of checking rules */
export interface RuleCheckResult {
  rules: InvariantRule[];
  violations: RuleViolation[];
  errors: string[];
}
