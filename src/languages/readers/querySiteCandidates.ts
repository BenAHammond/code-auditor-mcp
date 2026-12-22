/**
 * Spec 70 Item 4 (step 3) — the per-file `query-site-candidates` producer.
 *
 * The extract half of the corpus `query-sites` reduction. The legacy
 * `query-sites` producer did two jobs: locate each DB-query site (a provenance-free
 * text + function scan) and gate the file on DB context (`passesFileGate`, which
 * needs the cross-file `dbProvenanced` seed). The collapse splits them: this
 * producer runs only the location job — extracting every site and attributing it
 * to its innermost enclosing function — *un-gated*, while the corpus producer
 * re-applies the gate once the `receiver-provenance` fixed point supplies the seed.
 *
 * `hasSqlTag` is the one gate input the corpus producer cannot re-derive (it scans
 * source text), so it is projected here alongside the sites. `dbActivity` travels
 * in `receiver-activity`; `dbProvenanced` is re-derived corpus-side by
 * `classifyBuildProvenance`. The producer emits one fragment per TS-family file
 * (null-or-value) so the corpus producer sees every file, not just the ones with
 * sites.
 */

import type { ReaderFile } from '../readerFile.js';
import type { QuerySiteCandidatesFact, QuerySiteFact } from '../../facts/sql.js';
import { extractQuerySiteOffsets } from './querySiteOffsets.js';
import { offsetToLocation } from './dynamicSqlCandidates.js';
import { hasSqlTag } from '../sql/sqlTags.js';

/** True when `loc` falls inside the span [start, end]. All are 1-based
 *  line/column (the adapter's convention). */
function contains(
  start: { line: number; column: number },
  end: { line: number; column: number },
  loc: { line: number; column: number },
): boolean {
  const afterStart =
    start.line < loc.line || (start.line === loc.line && start.column <= loc.column);
  const beforeEnd = end.line > loc.line || (end.line === loc.line && end.column >= loc.column);
  return afterStart && beforeEnd;
}

/** True when `a` starts at or after `b` — the "innermost wins" tiebreak: among
 *  the functions containing a site, the one with the latest start is the deepest
 *  (a nested closure's start is inside its parent's span, hence later). */
function startsAtOrAfter(
  a: { line: number; column: number },
  b: { line: number; column: number },
): boolean {
  return a.line > b.line || (a.line === b.line && a.column >= b.column);
}

/**
 * The file's source with every comment's text replaced by spaces, newlines
 * kept, so offsets, lines and columns are unchanged. Comments come from the
 * syntax tree, which already tells a `//` in a string from one in code. A
 * comment that describes SQL or names a `.run()` call is not a query site.
 *
 * @param file - The parsed file.
 * @returns The source, comments blanked.
 */
function blankComments(file: ReaderFile): string {
  const { adapter, source } = file;
  const chars = source.split('');
  const stack = [file.ast.root];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (adapter.getNodeType(node) === 'comment') {
      for (let i = node.range[0]; i < node.range[1]; i++) if (chars[i] !== '\n') chars[i] = ' ';
      continue;
    }
    stack.push(...adapter.getChildren(node));
  }
  return chars.join('');
}

/** The query-method call names the text scan reports (`.query(`, `.run(`, …);
 *  any other site method is a SQL keyword read from a string. */
const CALL_METHODS = new Set(['query', 'execute', 'run', 'first', 'raw', 'batch', 'all', 'exec']);

/**
 * The [start, end) offsets of the text inside the file's string and template
 * literals, `${…}` substitutions left out (they are code). A call-shaped
 * `.query(` there is text, not a call.
 *
 * @param file - The parsed file.
 * @returns The literal text ranges.
 */
function stringTextRanges(file: ReaderFile): [number, number][] {
  const { adapter } = file;
  const ranges: [number, number][] = [];
  const stack = [file.ast.root];
  for (let node = stack.pop(); node; node = stack.pop()) {
    const type = adapter.getNodeType(node);
    if (type === 'string' || type === 'template_string') {
      let at = node.range[0];
      for (const child of adapter.getChildren(node)) {
        if (adapter.getNodeType(child) !== 'template_substitution') continue;
        ranges.push([at, child.range[0]]);
        at = child.range[1];
        stack.push(child);
      }
      ranges.push([at, node.range[1]]);
      continue;
    }
    stack.push(...adapter.getChildren(node));
  }
  return ranges;
}

/**
 * One file's un-gated located DB-query sites plus its sql-tag gate signal.
 *
 * @param file - The parsed file whose query sites are located.
 * @returns A one-element array carrying the sites and `hasSqlTag`.
 */
export function extractQuerySiteCandidates(file: ReaderFile): QuerySiteCandidatesFact[] {
  const functions = file.adapter.extractFunctions(file.ast);

  // A language that reads its round trips from the tree (Go) supplies them; the
  // TypeScript family is located by the text scan.
  const located = file.adapter.querySites
    ? file.adapter.querySites(file.ast, file.source)
    : (() => {
      const inString = stringTextRanges(file);
      return extractQuerySiteOffsets(blankComments(file))
        // A call name inside a string is text; a SQL keyword there is the query.
        .filter((site) => !CALL_METHODS.has(site.method) || !inString.some(([a, b]) => site.offset > a && site.offset < b))
        .map((site) => ({
          ...offsetToLocation(file.source, site.offset, { line: 1, column: 1 }),
          method: site.method,
        }));
    })();
  const sites: QuerySiteFact[] = [];
  for (const site of located) {
    const loc = { line: site.line, column: site.column };
    // Innermost enclosing function: the containing function with the latest start.
    let enclosing: { name: string; start: { line: number; column: number } } | null = null;
    for (const fn of functions) {
      if (
        contains(fn.location.start, fn.location.end, loc) &&
        (enclosing === null || startsAtOrAfter(fn.location.start, enclosing.start))
      ) {
        enclosing = { name: fn.name, start: fn.location.start };
      }
    }
    sites.push({
      file: file.file,
      line: loc.line,
      column: loc.column,
      method: site.method,
      functionLine: enclosing?.start.line ?? null,
      functionColumn: enclosing?.start.column ?? null,
      functionName: enclosing?.name ?? null,
    });
  }

  return [{ file: file.file, format: file.format, sites, hasSqlTag: hasSqlTag(file.source) }];
}
