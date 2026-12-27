/**
 * Spec 68 §3.2 — the per-file `dynamic-sql` producer.
 *
 * Collects a file's dangerous query/execute string-argument call sites as a pure
 * per-file processor: the candidates the `dynamic-sql-construction` rule reads.
 *
 * `DynamicSqlCandidate` is structurally identical to the `DynamicSqlFact` fact,
 * so the mapping is the identity — this module owns only the `ReaderFile` → fact
 * unwrapping, and the fact shape is pinned in `phase/types.ts`.
 */

import type { ReaderFile } from '../readerFile.js';
import type { DynamicSqlFact } from '../../facts/sql.js';
import { collectDynamicSqlCandidates } from './dynamicSqlCandidates.js';

/** Extract the per-file dynamic-SQL construction candidates from one parsed file. */
export function extractDynamicSql(file: ReaderFile): DynamicSqlFact[] {
  return collectDynamicSqlCandidates(file.ast, file.adapter, file.source);
}
