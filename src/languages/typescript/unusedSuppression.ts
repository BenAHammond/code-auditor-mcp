/**
 * Whether a TS/JS declaration carries its linter's own "this is unused on
 * purpose" directive: ESLint's or oxlint's `disable-next-line` on the comment
 * line above it (or `disable-line` on its own line) aimed at `no-unused-vars`
 * (any plugin prefix) or naming no rule, or Biome's
 * `biome-ignore lint/correctness/noUnusedVariables`. The author has already
 * recorded that nothing uses it, so an unused-symbol finding repeats that.
 */

const NEXT_LINE = /(?:eslint|oxlint)-disable-next-line\b(.*)$/;
const SAME_LINE = /(?:eslint|oxlint)-disable-line\b(.*)$/;
const BIOME = /biome-ignore\s+lint\/correctness\/noUnusedVariables\b/;

/** Does a directive's rule list (text after the directive) cover no-unused-vars? An empty list disables every rule. */
function coversUnused(ruleText: string): boolean {
  const rules = ruleText.replace(/\*\/.*$/, '').replace(/\s--\s.*$/, '').trim();
  if (rules === '') return true;
  return rules.split(/[\s,]+/).some((r) => r === 'no-unused-vars' || r.endsWith('/no-unused-vars'));
}

/**
 * @param lines The file's source lines.
 * @param line The 1-based line the declaration starts on.
 * @returns True when such a directive covers the declaration.
 */
export function tsDeclaredUnused(lines: readonly string[], line: number): boolean {
  const above = (lines[line - 2] ?? '').trim();
  if (above.startsWith('//') || above.startsWith('/*')) {
    const m = NEXT_LINE.exec(above);
    if (m && coversUnused(m[1])) return true;
    if (BIOME.test(above)) return true;
  }
  const own = SAME_LINE.exec(lines[line - 1] ?? '');
  return !!own && coversUnused(own[1]);
}
