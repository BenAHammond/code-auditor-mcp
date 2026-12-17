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
