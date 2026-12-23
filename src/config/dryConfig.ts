/**
 * The DRY rules' threshold defaults, used for every option a config leaves
 * unset. This is the one declaration: the effective config
 * (src/config/effectiveConfig.ts), the public `defaults.dry` namespace
 * (src/config/defaults.ts) and the code-block rules (src/phase/rules/dry.ts)
 * all read it.
 */

export interface DRYAnalyzerConfig {
  minLineThreshold?: number;
  similarityThreshold?: number;
  excludePatterns?: string[];
  checkImports?: boolean;
  checkStrings?: boolean;
  /**
   * #132: Enables dry/similar-expression analysis — near-identical object
   * literals and fluent call chains that share a field/method sequence.
   * Default true (see DEFAULT_DRY_CONFIG).
   */
  checkExpressionSimilarity?: boolean;
  /**
   * #132: Minimum number of field/method names two fragments must share (as a
   * common subsequence) before they count as "near-identical". Default 4, so a
   * 3-method chain (.select().from().where()) never fires, but a 4-method chain
   * (.update().set().where().returning()) and the 5-field resultSummary do.
   */
  minShapeNames?: number;
  ignoreComments?: boolean;
  ignoreWhitespace?: boolean;
}

/** The DRY rules' defaults, used for every option a config leaves unset. */
export const DEFAULT_DRY_CONFIG: DRYAnalyzerConfig = {
  // R3.2: floor raised from 5 → 15
  minLineThreshold: 15,
  similarityThreshold: 0.85,
  // No built-in test-file patterns: which files are tests is decided once, by
  // the top-level `excludePaths` (whose defaults carry the test runners'
  // discovery globs). This key narrows DRY alone, and is empty unless a project
  // sets it.
  excludePatterns: [],
  // R4.1: sub-rules disabled by default
  checkImports: false,
  checkStrings: false,
  ignoreComments: true,
  ignoreWhitespace: true,
  // #132: expression similarity ON by default. Fluent library/builder chains
  // (query builders, schema builders, Zod validators, commander, promises, DOM
  // and stdlib method chains) are filtered out of the signal — they are the
  // library's API surface, not duplicated logic — and unrelated schema literals
  // are excluded by requiring object literals to target the same identifier. So
  // the rule fires on real duplication — `resultSummary` built twice — without
  // flooding a default audit.
  checkExpressionSimilarity: true,
  minShapeNames: 4,
};
