/**
 * Reader-facing names for the function identity labels facts carry.
 */

/**
 * The reader-facing name of an identity label (`functionIdentityLabel` in languages/functionIdentity.ts):
 * the declared name, `top-level code`, or `the anonymous function at line N`
 * for a coordinate label. A message names a function a reader can find, never
 * the internal coordinate key.
 *
 * @param label - An identity label, or undefined when none was recorded.
 * @returns The name to show.
 */
export function describeFunctionLabel(label: string | undefined): string {
  if (!label || label === 'top-level') return 'top-level code';
  const coordinate = /^fn:(\d+):\d+$/.exec(label);
  return coordinate ? `the anonymous function at line ${coordinate[1]}` : label;
}
