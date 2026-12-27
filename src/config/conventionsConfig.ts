/**
 * The conventions rules' mining defaults: the corpus size a convention needs,
 * the share that makes a pattern the directory's convention, and the cap per
 * domain. Used for every option a config leaves unset.
 */
import type { ConventionsAnalyzerConfig } from '../types.js';

/** Default conventions mining thresholds. */
export const DEFAULT_CONVENTIONS_CONFIG: ConventionsAnalyzerConfig = {
  minCorpus: 20,
  pairConfidence: 0.9,
  modeShare: 0.8,
  maxConventionsPerDomain: 200,
};
