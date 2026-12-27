/**
 * Reading a rule's numeric thresholds from the resolved config values.
 */
import type { ThresholdValues } from './types.js';

/**
 * A numeric threshold, or the rule's default when the config sets none.
 *
 * @param t - The rule's resolved threshold values.
 * @param key - The threshold's config key.
 * @param fallback - The rule's default.
 * @returns The configured number, or `fallback` when it is absent or not a number.
 */
export function thresholdNumber(t: ThresholdValues, key: string, fallback: number): number {
  const v = t[key];
  return typeof v === 'number' ? v : fallback;
}
