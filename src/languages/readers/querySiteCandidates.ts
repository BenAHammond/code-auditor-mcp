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
import type { QuerySiteCandidatesFact, QuerySiteFact, QuerySiteHandle } from '../../facts/sql.js';
import { extractQuerySiteOffsets } from './querySiteOffsets.js';
import { offsetToLocation } from './dynamicSqlCandidates.js';
import { hasSqlTag } from '../sql/sqlTags.js';
import { sendingCallResolver } from './dataAccessCandidates.js';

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
    if (adapter.isComment(node)) {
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

/** The row readers chained onto a prepared statement (`.prepare(sql).get(`). */
const ROW_READERS = new Set(['get', 'iterate']);

/** Whether a site's method is a SQL keyword read from a string, not a call. */
function isStatementText(method: string): boolean {
  return !CALL_METHODS.has(method) && !ROW_READERS.has(method);
}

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
    if (adapter.isStringLiteral(node)) {
      let at = node.range[0];
      for (const value of adapter.interpolatedValues(node) ?? []) {
        ranges.push([at, value.range[0]]);
        at = value.range[1];
        stack.push(value);
      }
      ranges.push([at, node.range[1]]);
      continue;
    }
    stack.push(...adapter.getChildren(node));
  }
  return ranges;
}

/**
 * The names of the file's own functions whose bodies make no call: a SQL
 * string handed to one is formatted or stored, never sent. Every function
 * that runs its SQL argument (a wrapper) calls something to do it.
 *
 * @param file - The parsed file.
 * @param functions - The file's functions.
 * @returns Their names.
 */
function plainHelpers(file: ReaderFile, functions: ReturnType<ReaderFile['adapter']['extractFunctions']>): Set<string> {
  const calls = file.adapter.nodesOfKind(file.ast.root, 'call').map((c) => c.location.start);
  const out = new Set<string>();
  for (const fn of functions) {
    if (!fn.name || calls.some((at) => contains(fn.location.start, fn.location.end, at) && startsAtOrAfter(at, fn.location.start) && !samePosition(at, fn.location.start))) continue;
    out.add(fn.name);
  }
  return out;
}

/** Whether two 1-based positions are the same. */
function samePosition(a: { line: number; column: number }, b: { line: number; column: number }): boolean {
  return a.line === b.line && a.column === b.column;
}

/**
 * The call a SQL string is sent by, or null when nothing sends it: it is
 * passed to no call, or to one of the file's own plain helpers.
 *
 * @param handle - The identity of the call the string is passed to, or null.
 * @param helpers - The file's plain helpers' names.
 * @returns The sending call's identity, or null.
 */
function sender(handle: QuerySiteHandle | null, helpers: ReadonlySet<string>): QuerySiteHandle | null {
  return handle && handle.calleeType === 'identifier' && handle.name !== null && helpers.has(handle.name) ? null : handle;
}

/**
 * One file's un-gated located DB-query sites plus its sql-tag gate signal.
 *
 * @param file - The parsed file whose query sites are located.
 * @returns A one-element array carrying the sites and `hasSqlTag`.
 */
export function extractQuerySiteCandidates(file: ReaderFile): QuerySiteCandidatesFact[] {
  const functions = file.adapter.extractFunctions(file.ast);
  const helpers = plainHelpers(file, functions);

  // A language that reads its round trips from the tree (Go) supplies them; the
  // TypeScript family is located by the text scan.
  const located: readonly { line: number; column: number; method: string; handle?: QuerySiteHandle | null }[] = file.adapter.querySites
    ? file.adapter.querySites(file.ast, file.source)
    : (() => {
      const inString = stringTextRanges(file);
      const sendingCall = sendingCallResolver(file);
      return extractQuerySiteOffsets(blankComments(file))
        // A call name inside a string is text; a SQL keyword there is the query.
        .filter((site) => !CALL_METHODS.has(site.method) || !inString.some(([a, b]) => site.offset > a && site.offset < b))
        .map((site) => ({
          ...offsetToLocation(file.source, site.offset, { line: 1, column: 1 }),
          method: site.method,
          // A SQL string is judged corpus-side by the call it is passed to; an
          // execution call (`.run(`, `.all(`) is its own site.
          ...(isStatementText(site.method) ? { handle: sender(sendingCall(site.offset), helpers) } : {}),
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
      ...(site.handle !== undefined ? { handle: site.handle } : {}),
    });
  }

  return [{ file: file.file, format: file.format, sites, hasSqlTag: hasSqlTag(file.source) }];
}
