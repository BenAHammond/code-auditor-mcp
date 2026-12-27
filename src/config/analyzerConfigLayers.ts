/**
 * Analyzer-config layers merge per analyzer and per key: a later layer wins on
 * a key it sets, and every key it does not set keeps the earlier value. Used
 * for the project file → stored (`config set`) → call layers and for presets.
 */

/** Whether `value` is a plain object (not null, not an array). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Merge `overlay` into `base` recursively: nested objects merge, anything else
 * (scalars, arrays) is replaced.
 *
 * @param base - The earlier layer.
 * @param overlay - The later layer; its keys win.
 * @returns A new object; neither input is modified.
 */
export function deepMerge(base: Record<string, unknown>, overlay: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overlay)) {
    out[key] = isPlainObject(value) && isPlainObject(out[key]) ? deepMerge(out[key] as Record<string, unknown>, value) : value;
  }
  return out;
}

/**
 * Merge analyzer-config layers, earliest first.
 *
 * @param layers - Each layer's `analyzerConfigs` (namespace → settings), or undefined when that layer sets none.
 * @returns The merged configs, or undefined when no layer sets any.
 */
export function mergeAnalyzerConfigs(...layers: ReadonlyArray<Record<string, unknown> | undefined>): Record<string, unknown> | undefined {
  const present = layers.filter((l): l is Record<string, unknown> => isPlainObject(l));
  return present.length === 0 ? undefined : present.reduce<Record<string, unknown>>((acc, l) => deepMerge(acc, l), {});
}
