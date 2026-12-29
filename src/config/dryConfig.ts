/**
 * The DRY rules' threshold defaults, used for every option a config leaves
 * unset. This is the one declaration: the effective config
 * (src/config/effectiveConfig.ts), the public `defaults.dry` namespace
 * (src/config/defaults.ts) and the code-block rules (src/phase/rules/dry.ts)
 * all read it.
 */

/**
 * The `dry` namespace of analyzer config: thresholds and exclusions that control when the
 * DRY analyzer reports duplicated code.
 */
export interface DRYAnalyzerConfig {
  minLineThreshold?: number;
  similarityThreshold?: number;
  excludePatterns?: string[];
  /**
   * #132: Minimum number of field/method names two fragments must share (as a
   * common subsequence) before they count as "near-identical". Default 4, so a
   * 3-method chain (.select().from().where()) never fires, but a 4-method chain
   * (.update().set().where().returning()) and the 5-field resultSummary do.
   */
  minShapeNames?: number;
}

/**
 * The DRY rules' defaults, used for every option a config leaves unset. Every
 * DRY rule always runs: config tunes thresholds, it does not select rules
 * (so there is no checkImports / checkStrings / checkExpressionSimilarity).
 */
export const DEFAULT_DRY_CONFIG: DRYAnalyzerConfig = {
  // R3.2: floor raised from 5 → 15
  minLineThreshold: 15,
  similarityThreshold: 0.85,
  // No built-in test-file patterns: which files are tests is decided once, by
  // the top-level `excludePaths` (whose defaults carry the test runners'
  // discovery globs). This key narrows DRY alone, and is empty unless a project
  // sets it.
  excludePatterns: [],
  minShapeNames: 4,
};

/** Diverging-clone detection: how far a pair's similarity must fall, and for how many consecutive runs. */
export interface DivergenceConfig {
  divergenceThreshold?: number;
  divergenceRuns?: number;
}

/** The diverging-clone defaults, used when `analyzerConfigs.dry.divergence` is unset. */
export const DEFAULT_DIVERGENCE_CONFIG: Required<DivergenceConfig> = {
  divergenceThreshold: 0.05,
  divergenceRuns: 2,
};
