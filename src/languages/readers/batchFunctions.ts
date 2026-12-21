/**
 * Spec 68 §3.2 — the per-file `batch-functions` producer.
 *
 * Re-homes the legacy `CrossDomainAnalyzer.enclosingFunctionBatches` re-parse
 * (`readFileSync` + `parseFile` + ancestor walk) as a fact: instead of a rule
 * reaching the file system and an AST at analysis time to ask "does the function
 * enclosing this write line call `.batch(`?", the producer walks the file's AST
 * once and projects every function whose full source span contains `.batch(`.
 *
 * A `.batch(` commit is the transaction scope (Cloudflare D1 / SQLite batching):
 * writes accumulated into prepared statements and committed in one batch carry
 * no transaction-boundary risk, so `multi-table-write` must not flag them. The
 * same holds for `.transaction(` — better-sqlite3's `db.transaction(fn)` wraps
 * its callback's statements in a single atomic transaction, so a multi-table
 * write inside it has no partial-failure boundary either (`clearIndex`'s
 * transaction-wrapped `DELETE FROM` sequence is the self-audit case). Both
 * commit forms are recognised here as one "transaction-scope" signal.
 *
 * The producer runs the *same* node set and the *same* span test as the legacy
 * walk — `FUNCTION_NODE_TYPES` (including `generator_function`, which
 * the adapter's `extractFunctions` set omits) and a substring test over the
 * node's full byte range — so a batch/transaction in a nested callback still
 * clears the enclosing outer function, exactly as the legacy ancestor walk did.
 *
 * The fact carries the location span (`startLine`/`endLine`), not the range: the
 * legacy walk located the enclosing function by `loc.start.line <= writeLine <=
 * loc.end.line`, then tested the full range. The rule re-applies that same
 * location containment over this plain data.
 */

import type { ReaderFile } from '../readerFile.js';
import type { BatchFunctionFact } from '../../facts/literals.js';
import type { ASTNode } from '../types.js';
import { isFunctionNodeType } from './functionConcerns.js';

/** The function node types the legacy `enclosingFunctionBatches` recognized. */
/** A call that opens a batch or transaction: TypeScript's `.batch(` /
 *  `.transaction(`; Go's database/sql `BeginTx`/`Begin`, pgx `SendBatch`, and
 *  GORM's `Transaction`. */
const BATCH_MARKERS = ['.batch(', '.transaction(', '.BeginTx(', '.Begin(', '.SendBatch(', '.Transaction('];

/**
 * One file's batch-containing functions as `BatchFunctionFact[]`.
 *
 * @param file - The parsed file whose AST is walked for `.batch(` commits.
 * @returns The batch-containing functions in the file.
 */
export function extractBatchFunctions(file: ReaderFile): BatchFunctionFact[] {
  const out: BatchFunctionFact[] = [];
  const walk = (node: ASTNode): void => {
    if (isFunctionNodeType(node.type)) {
      const loc = node.location;
      const range = node.range;
      if (loc && range) {
        const span = file.source.slice(range[0], range[1]);
        if (BATCH_MARKERS.some((m) => span.includes(m))) {
          out.push({ file: file.file, startLine: loc.start.line, endLine: loc.end.line });
        }
      }
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(file.ast.root);
  return out;
}
