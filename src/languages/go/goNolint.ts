/**
 * golangci-lint's `//nolint` directive: the Go ecosystem's own way to record a
 * reviewed suppression. `//nolint` silences every linter, `//nolint:a,b` the
 * named ones, optionally followed by ` // reason`. It applies to the line it
 * ends, or, written on a line of its own, to the line after it.
 *
 * Code Auditor honors it for the rules that mirror a golangci linter (a
 * discarded error is `errcheck`'s), so a team's existing reviewed suppressions
 * are not reported again.
 */

const NOLINT = /\/\/nolint(?::([\w,-]+))?(?=\s|$)/;

function directiveCovers(text: string, linter: string): boolean {
  const m = NOLINT.exec(text);
  if (!m) return false;
  return m[1] === undefined || m[1].split(',').includes(linter);
}

/**
 * Does a `//nolint` directive covering `linter` apply to `line`?
 *
 * @param lines The file's source lines.
 * @param line The 1-based line of the statement.
 * @param linter The golangci linter the rule mirrors (`errcheck`).
 * @returns True when the line ends with such a directive, or the line before
 *   it is a comment line carrying one.
 */
export function goNolintCovers(lines: readonly string[], line: number, linter: string): boolean {
  const own = lines[line - 1] ?? '';
  if (directiveCovers(own, linter)) return true;
  const above = (lines[line - 2] ?? '').trim();
  return above.startsWith('//') && directiveCovers(above, linter);
}

/** gosec's `#nosec`, optionally listing the rules it covers (`#nosec G201 G202`,
 *  `#nosec G202,G104`), before an optional `-- reason`. */
const NOSEC = /#nosec(?![\w-])((?:[\s,]+G\d+)*)/;

function nosecCovers(text: string, rules: readonly string[]): boolean {
  const m = NOSEC.exec(text);
  if (!m) return false;
  const listed = m[1].split(/[\s,]+/).filter(Boolean);
  return listed.length === 0 || listed.some((r) => rules.includes(r));
}

/**
 * Has the team recorded a reviewed gosec suppression for `line`? gosec's own
 * `#nosec` (bare, or listing one of `rules`; a `-- reason` may follow) or
 * golangci's `//nolint:gosec`, on the line itself or on a comment line
 * directly above it — the statement gosec would report.
 *
 * @param lines The file's source lines.
 * @param line The 1-based line of the statement.
 * @param rules The gosec rule ids the finding mirrors (`G201`, `G202`).
 * @returns True when such a suppression covers the line.
 */
export function goSecurityReviewed(lines: readonly string[], line: number, rules: readonly string[]): boolean {
  if (goNolintCovers(lines, line, 'gosec')) return true;
  const own = trailingComment(lines[line - 1] ?? '');
  if (own !== null && nosecCovers(own, rules)) return true;
  const above = (lines[line - 2] ?? '').trim();
  return above.startsWith('//') && nosecCovers(above, rules);
}

/** gosec's rules for SQL text built from values: G201 (a format string), G202 (concatenation). */
export const GOSEC_SQL_RULES: readonly string[] = ['G201', 'G202'];

/** The text of a line's trailing `//` comment, skipping `//` inside string,
 *  raw-string and rune literals; null when the line has none. */
function trailingComment(line: string): string | null {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote !== '`') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === '`' || ch === "'") {
      quote = ch;
    } else if (ch === '/' && line[i + 1] === '/') {
      return line.slice(i + 2).trim();
    }
  }
  return null;
}

/** A tool directive (`//nolint`, `//go:generate`, `//lint:ignore`) is not an explanation. */
const DIRECTIVE = /^(nolint|go:|lint:|\+build)/;

/** A note that the work is unfinished says the opposite of "deliberate". */
const UNFINISHED = /^(TODO|FIXME|XXX|HACK|BUG)\b/i;

/** A machine marker (`want: error-handling`, `ignore: G104, G107`): one key
 *  and a list of identifiers, not a sentence. */
const MARKER = /^[\w-]+:\s*[\w./-]+(\s*,\s*[\w./-]+)*\s*(;.*)?$/;

/**
 * Whether the author wrote down why a statement is the way it is: a `//`
 * comment with words in it at the end of the statement's line, or on the line
 * directly above. Directives, machine markers (`key: id, id`) and notes that
 * the work is unfinished (`TODO`, `FIXME`, `XXX`, `HACK`, `BUG`) do not count.
 *
 * @param lines - The file's source lines.
 * @param line - The statement's 1-based line.
 * @returns True when such a comment is present.
 */
export function goCommentExplains(lines: readonly string[], line: number): boolean {
  const says = (text: string | null): boolean =>
    text !== null && /\w/.test(text) && !DIRECTIVE.test(text) && !UNFINISHED.test(text) && !MARKER.test(text);
  if (says(trailingComment(lines[line - 1] ?? ''))) return true;
  const above = (lines[line - 2] ?? '').trim();
  return above.startsWith('//') && says(above.slice(2).trim());
}
