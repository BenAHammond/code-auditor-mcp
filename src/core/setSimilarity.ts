/**
 * Prefix filtering for set-similarity joins: the shared arithmetic behind the
 * duplicate-code and duplicate-declaration-block searches.
 */

/**
 * How many of a set's rarest elements must be indexed so that any two sets at
 * Jaccard similarity ≥ `threshold` share at least one indexed element.
 * The small epsilon keeps a product that floating point lands just above an
 * integer (0.56 × 25 = 14.000000000000002) from shortening the prefix by one.
 *
 * @param size - The set's element count.
 * @param threshold - The Jaccard threshold, between 0 and 1.
 * @returns The prefix length (may exceed `size` at threshold 0; callers clamp).
 */
export function jaccardPrefixLength(size: number, threshold: number): number {
  return size - Math.ceil(threshold * size - 1e-9) + 1;
}
