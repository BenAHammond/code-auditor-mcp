/**
 * Style class usages read from a file's text: each class name a `class` or
 * `className` attribute applies in markup or JSX, with its line.
 */

import { STYLE_MARKUP_EXTENSIONS } from '../../utils/fileDiscovery.js';
import type { StyleClassUsage } from '../../facts/styles.js';

/**
 * Extract class usage from a source file.
 * Looks for className="..." attributes in JSX and class="..." in HTML.
 * @param filePath The source file path.
 * @param sourceCode The raw source text.
 * @returns The class usages extracted from the source.
 */
export function extractClassUsage(
  filePath: string,
  sourceCode: string,
): StyleClassUsage[] {
  const usage: StyleClassUsage[] = [];
  const ext = filePath.includes('.') ? filePath.slice(filePath.lastIndexOf('.')) : '';

  // Class usage only exists in files that can carry a real class/className
  // attribute: JSX (`.tsx`/`.jsx`) and markup (`.html`/`.astro`/`.vue`/`.svelte`).
  // Data/config files (`.json`, `.sql`, `.toml`, `.prisma`), `.go`, and
  // stylesheets can contain `class`/`className` substrings inside string literals
  // (Bug #3 — e.g. an audit-report.json embedding a raw source snippet with
  // `error_class = 'zombie-capped'`); those must never reach the class-usage table.
  //
  // Plain `.ts`/`.js` (and their `.mts`/`.cts`/`.mjs`/`.cjs` variants) are excluded
  // for the same reason: with no JSX, a `class="…"` substring there is always inside
  // a string or template literal — HTML being generated (e.g. htmlReportGenerator.ts),
  // whose stylesheet is typically embedded in the same file and not indexed. Flagging
  // it undefined-class is a false positive, so gate extraction to the extensions that
  // actually carry real class attributes.
  const JSX_EXTENSIONS = ['.tsx', '.jsx'];
  const CLASS_USAGE_EXTENSIONS = [...JSX_EXTENSIONS, ...STYLE_MARKUP_EXTENSIONS];
  if (!CLASS_USAGE_EXTENSIONS.includes(ext)) return [];

  // Determine mechanism by file type
  let mechanism: StyleClassUsage['mechanism'] = 'class';
  if (JSX_EXTENSIONS.includes(ext)) {
    mechanism = 'className';
  }

  // Match className="..." or class="..." as an attribute. The leading \b word
  // boundary is load-bearing: without it, `class` matches as a substring of
  // identifiers like `error_class` (and `className` inside `myclassName`), so a
  // SQL string literal such as `error_class = 'zombie-capped'` leaks its
  // *value* into the class-usage table and is later flagged undefined-class.
  const attrRegex = /\b(?:className|class)\s*=\s*(?:"([^"]*)"|'([^']*)'|\{(["'`])((?:(?!\3).)*)\3\})/g;
  let match: RegExpExecArray | null;

  while ((match = attrRegex.exec(sourceCode)) !== null) {
    const value = match[1] ?? match[2] ?? match[4] ?? '';
    const line = sourceCode.slice(0, match.index).split('\n').length;
    const classes = value.split(/\s+/).filter(Boolean);

    // Any className wrapped in {…} is dynamic — the expression can produce
    // arbitrary class names at runtime (variables, ternaries, clsx calls,
    // template literals, etc.). Mark all extracted fragments as unresolvable
    // so the undefined-class detector skips them individually rather than
    // false-flagging runtime values as missing CSS definitions.
    // Spec 22 Task #254 — root cause: the old code only set unresolvable
    // when the expression contained ${} template interpolation, missing
    // simple variable/ternary/function-call expressions.
    const isDynamic = !!(match[4] ?? match[3]);

    for (const className of classes) {
      // Skip obvious static utility fragments from dynamic expressions
      if (!className || className.length === 0) continue;

      usage.push({
        className: className.trim(),
        filePath,
        line,
        mechanism,
        unresolvable: isDynamic,
      });
    }
  }

  return usage;
}
