/**
 * Levenshtein edit distance with a ceiling, for near-miss suggestions
 * ("did you mean users?"). Only distances within the ceiling matter, so the
 * computation stops as soon as no alignment can come back under it.
 */

/**
 * The edit distance between two strings, or Infinity when it exceeds `maxDist`.
 *
 * @param a - One string.
 * @param b - The other string.
 * @param maxDist - The largest distance the caller can use.
 * @returns The insert/delete/substitute count, or Infinity when it is over `maxDist`.
 */
export function editDistance(a: string, b: string, maxDist: number): number {
  if (Math.abs(a.length - b.length) > maxDist) return Infinity;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      row[j] = a[i - 1] === b[j - 1] ? prev[j - 1] : 1 + Math.min(prev[j - 1], prev[j], row[j - 1]);
      if (row[j] < rowMin) rowMin = row[j];
    }
    // Every later cell descends from this row, so none can fall below its minimum.
    if (rowMin > maxDist) return Infinity;
    prev = row;
  }
  const d = prev[b.length];
  return d > maxDist ? Infinity : d;
}
