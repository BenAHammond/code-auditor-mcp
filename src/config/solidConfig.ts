/**
 * The SOLID rules' threshold defaults, used for every option a config leaves
 * unset (src/phase/rules/solid.ts reads them through the effective config).
 */

/**
 * The `solid` namespace of analyzer config: size, parameter and complexity limits plus
 * toggles for the interface-size and Liskov checks.
 */
export interface SOLIDAnalyzerConfig {
  maxMethodsPerClass?: number;
  maxLinesPerMethod?: number;
  maxParametersPerMethod?: number;
  maxInterfaceMembers?: number;
  // R5.1: Per-method cyclomatic complexity threshold (true McCC via adapter.getComplexity())
  maxMethodComplexity?: number;
  // R5.2: Class-level aggregation threshold
  classAggregateComplexity?: number;
  checkInterfaceSize?: boolean;
  checkLiskovSubstitution?: boolean;
}

/** The SOLID analyzer's defaults, used for every option a config leaves unset. */
export const DEFAULT_SOLID_CONFIG: SOLIDAnalyzerConfig = {
  // Size thresholds re-calibrated 2026-09-12 (Spec — "size thresholds fire on
  // idiomatic code"). Old numbers (15/50/4/20/15/100) were never chosen
  // deliberately and flagged ordinary code: `function-length` at 50 produced 23
  // findings on a small React project with every correctness rule at zero.
  // Each new value is justified in the rule registry's `thresholdRationale`
  // (Spec 36 R5); see ruleRegistry.ts for the per-rule "old → new → why".
  maxMethodsPerClass: 20,
  maxLinesPerMethod: 200,
  maxParametersPerMethod: 6,
  maxInterfaceMembers: 25,
  // R5.1: Per-method cyclomatic complexity (true McCC). Left at 50 — McCC 50 is
  // already a genuinely large function, not idiomatic code (33 findings on a
  // private reference corpus, all real outliers). No raise; rationale in the registry.
  maxMethodComplexity: 50,
  // R5.2: Class-level aggregation
  classAggregateComplexity: 150,
  checkInterfaceSize: true,
  checkLiskovSubstitution: true,
};
