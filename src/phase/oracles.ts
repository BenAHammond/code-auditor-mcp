/**
 * Spec 69 R1 — the completeness oracles a file processor declares.
 *
 * Each oracle is one of two arms: a `counted` count of the fragments a file
 * *should* yield (a cheap, independent upper bound computed from the same input,
 * written for that processor), or an explicit `none` with the reason no statable
 * oracle exists. `none` is not an exemption — it is the report that closes the
 * silent-unprovable failure mode: the run enumerates it, named, with its reason.
 *
 * The counts here are deliberately dumber than the producer they shadow. A
 * producer runs the full extraction (metrics, classification, dedup); the oracle
 * counts raw tree nodes off the same tree. The gap — a producer emitting fewer
 * than the oracle expects — is the *residual* the aggregate gate pins (§69 R1,
 * criterion 4). An oracle is an upper bound, not a promise of equality: e.g.
 * `countFileSymbols` counts `method_definition` nodes, which the file-symbols
 * producer folds into their class symbol rather than emitting, so a class with
 * methods has a positive residual by design. The baseline records what each
 * number is composed of, so a residual of mostly-non-candidates is not later
 * read as missing input.
 *
 * The `measured` half is the same unit counted *inside* the emitted fragments.
 * For a per-fragment producer both count and measured count fragments; for an
 * aggregate producer (one fragment per file) `count` still counts the units, so
 * `measured` must read them from the fragment's payload — comparing a unit count
 * against `fragments.length` would be a meaningless 1-against-1.
 */

import type { ReaderFile } from '../languages/readerFile.js';
import type { FileImportsFact } from '../facts/imports.js';
import type { QuerySiteCandidatesFact } from '../facts/sql.js';
import type { GoPackageBindingFact } from '../facts/packageBindings.js';
import type { CompletenessOracle, OracleShortfall, ParsedFile, SchemaDeclaration } from './types.js';
import type { ReactComponentScan } from '../facts/react.js';
import type { SchemaUsageCandidatesFact } from '../facts/schema.js';
import type { StyleDeclarationsFile } from '../facts/styles.js';

/** A counted oracle: `count` returns the units one file should yield; `measured`
 *  reads the same unit back out of the emitted fragments.
 *
 * @param count The expected-unit counter, computed from the same input the
 *  processor walks.
 * @param measured Reads the same unit back out of the emitted fragments; defaults
 *  to the fragment-array length for one-fragment-per-unit producers.
 * @returns A counted completeness oracle pairing the two.
 */
export function countOracle(
  count: (file: ReaderFile) => number,
  measured: (fragments: readonly unknown[]) => number = (frags) => frags.length,
): CompletenessOracle {
  // An oracle is asked only of a file its producer parsed, so it has a tree.
  return { status: 'counted', count: (file: ParsedFile) => count(file as ReaderFile), measured };
}

/** A no-oracle: there is no statable count, and here is why. */
export function noOracle(reason: string): CompletenessOracle {
  return { status: 'none', reason };
}

/**
 * Compare a `counted` oracle against what its processor actually emitted for one
 * file. Returns the shortfall record when the emitted count fell below the
 * expected count, else `null`. The actual count is read through the oracle's own
 * `measured` so aggregate producers compare the unit inside their single
 * fragment, not the fragment array length. A `none` oracle never produces a
 * shortfall — its absence is enumerated by `noOracleProcessors`, not measured
 * here.
 *
 * @param oracle The completeness oracle to compare against (only `counted` ones).
 * @param file The parsed file whose emission is being checked.
 * @param fragments The fragments the file's processor actually emitted.
 * @param processorId The id of the processor being checked, recorded on a shortfall.
 * @returns A shortfall record when the emitted count fell below the expected
 *  count, otherwise `null`.
 */
export function oracleShortfall(
  oracle: CompletenessOracle,
  file: ParsedFile,
  fragments: readonly unknown[],
  processorId: string,
): OracleShortfall | null {
  if (oracle.status !== 'counted') return null;
  const expected = oracle.count(file);
  const actual = oracle.measured(fragments);
  return actual < expected ? { file: file.file, processor: processorId, expected, actual } : null;
}

/**
 * file-symbols, measured in declarations: a class symbol counts itself plus
 * each method riding on it, so it compares with {@link countGoFileSymbols}.
 *
 * @param fragments The file-symbols fragments for one file.
 * @returns The declaration count.
 */
export function measuredFileSymbolDeclarations(fragments: readonly unknown[]): number {
  let n = 0;
  for (const f of fragments as readonly { kind: string; methods?: readonly unknown[] }[]) {
    n += 1 + (f.kind === 'class' ? (f.methods?.length ?? 0) : 0);
  }
  return n;
}


// ── Measured helpers (aggregate producers) ────────────────────────────────────
// A producer that emits at most one fragment per file must compare the count of
// the units *inside* that fragment, not the fragment array length (which is 0 or
// 1 and proves nothing). Each helper reads the emitted payload back into the same
// unit its count function counted.

/** ddl-declarations — the DDL op count inside the (single) declaration fragment. */
export function measuredDdlOps(fragments: readonly unknown[]): number {
  return (fragments as SchemaDeclaration[]).reduce((n, f) => n + f.ops.length, 0);
}

/** style-declarations css/scss — the declaration count inside the fragment. */
export function measuredStyleDeclarations(fragments: readonly unknown[]): number {
  return (fragments as StyleDeclarationsFile[]).reduce((n, f) => n + f.declarations.length, 0);
}

/** react-component — the JSX element count across the file's components.
 *
 * @param fragments The emitted react-component fragments for one file.
 * @returns The total JSX element count summed across every component.
 */
export function measuredJsxElements(fragments: readonly unknown[]): number {
  return (fragments as ReactComponentScan[]).reduce(
    (n, f) => n + f.components.reduce((m, c) => m + (c.jsxElementDetails?.length ?? 0), 0),
    0,
  );
}

/** file-imports — the import specifier count inside the fragment. */
export function measuredFileImports(fragments: readonly unknown[]): number {
  return (fragments as FileImportsFact[]).reduce((n, f) => n + f.imports.length, 0);
}

/** go-package-bindings — the package-scope binding count inside the (single)
 *  fragment. */
export function measuredGoPackageBindings(fragments: readonly unknown[]): number {
  return (fragments as GoPackageBindingFact[]).reduce((n, f) => n + f.bindings.length, 0);
}

/** query-site-candidates — the located-site count across the file's candidate
 *  fragments. The producer emits one fragment per TS-family file carrying the
 *  `sites` array, so this sums the site count inside it (the same unit
 *  `countQuerySites` upper-bounds), not the fragment count. */
export function measuredQuerySites(fragments: readonly unknown[]): number {
  return (fragments as QuerySiteCandidatesFact[]).reduce((n, f) => n + f.sites.length, 0);
}

/** schema-usage-candidates — the candidate count across the file's candidate
 *  fragments. One fragment per TS-family file carries the seven candidate arrays
 *  (`ormRefs`, `ormObjectRefs`, `ormRelations`, `queryBuilderRefs`, `collectionAdapterRefs`, `tagged`, `dbCalls`);
 *  this sums their lengths (the unit `countSchemaUsage` upper-bounds), not the
 *  fragment count.
 * @param fragments - The schema-usage-candidates fragments to sum candidate counts across.
 * @returns The total candidate count across all fragments. */
export function measuredSchemaUsageCandidates(fragments: readonly unknown[]): number {
  return (fragments as SchemaUsageCandidatesFact[]).reduce(
    (n, f) =>
      n +
      f.ormRefs.length +
      f.ormObjectRefs.length +
      f.ormRelations.length +
      f.queryBuilderRefs.length +
      f.collectionAdapterRefs.length +
      f.tagged.length +
      f.dbCalls.length,
    0,
  );
}
