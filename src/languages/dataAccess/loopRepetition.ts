/**
 * Does a query inside loops run once per data item (an N+1)? The question is
 * asked of every loop around the query, innermost first, from each loop's
 * shape as its language adapter describes it (`describeLoop`) and from the
 * query's own SQL.
 */

import type { ASTNode, LanguageAdapter, LoopShape } from '../types.js';
import type { Dialect } from '../../facts/sql.js';
import { parseSql, readsABatchOfRows } from '../sql/sqlAst.js';
import { getCallExpressionCallee } from '../provenance/provenance.js';

import type { LoopPass } from '../../facts/dataAccess.js';
export type { LoopPass } from '../../facts/dataAccess.js';

/**
 * The loops around a query call, as {@link LoopPass}es.
 *
 * @param call The query call.
 * @param loops The loops enclosing it, innermost first.
 * @param adapter The file's language adapter.
 * @param sourceCode The file's source.
 * @returns One pass per loop, in the same order.
 */
export function loopPasses(call: ASTNode, loops: readonly ASTNode[], adapter: LanguageAdapter, sourceCode: string): LoopPass[] {
  const args = callArgumentNames(call, adapter, sourceCode);
  return loops.map((loop) => {
    const shape = adapter.describeLoop(loop);
    return {
      walks: shape.walks,
      endsInExit: shape.endsInExit,
      advancesArgument: [...args].some((name) => shape.writes.has(name)),
      drainsPages: shape.drainsPages ?? false,
      waitsEachPass: shape.waitsEachPass ?? false,
    };
  });
}

/**
 * Does the query repeat once per data item? Not when every loop around it is
 * one of these:
 * - it walks a collection written in the code: a count fixed by the source;
 * - it steps through data a batch at a time (`i += size`): once per batch;
 * - it is a retry: its body always ends by leaving the loop, so it repeats only
 *   through `continue`;
 * - it is pagination or batched work: it walks no collection, the statement
 *   reads or writes a batch of rows, and one of its arguments is a value the
 *   loop advances;
 * - it drains pages: it walks no collection and leaves as soon as a fetch comes
 *   back empty, so every statement in it runs once per page;
 * - it polls: it waits on every pass before running again, so it repeats once
 *   per wait, not once per item.
 * One loop over data anywhere in the chain makes it per-item again.
 *
 * @param passes The loops around the query, innermost first.
 * @param batch Whether the statement reads or writes a batch of rows (see {@link statementIsABatch}).
 * @returns True when the query runs once per item of some data.
 */
export function repeatsPerItem(passes: readonly LoopPass[], batch: boolean): boolean {
  return !passes.every((pass) =>
    pass.walks === 'literal' || pass.walks === 'batch' || pass.endsInExit
    || (pass.walks === 'none' && batch && pass.advancesArgument)
    || (pass.walks === 'none' && pass.drainsPages === true)
    || pass.waitsEachPass === true);
}

/**
 * Does a statement read or write a batch of rows (`LIMIT $2`, `LIMIT 500`, not
 * `LIMIT 1`)?
 *
 * @param sqlArg The statement's static SQL, or null when unknown.
 * @param dialect The dialect to parse it in.
 * @returns False when the SQL is unknown or does not parse.
 */
export function statementIsABatch(sqlArg: string | null, dialect: Dialect): boolean {
  if (sqlArg === null) return false;
  const parsed = parseSql(sqlArg, dialect);
  if (parsed.ok) return readsABatchOfRows(parsed.ast);
  // A value spliced where a table is named (`FROM %s` → `FROM ?`) leaves no
  // parseable statement. Whether it reads a batch does not depend on which
  // table, so read it again with a stand-in name there.
  const named = sqlArg.replace(SPLICED_RELATION, '$1$2spliced_relation');
  if (named === sqlArg) return false;
  const retried = parseSql(named, dialect);
  return retried.ok && readsABatchOfRows(retried.ast);
}

/**
 * Does a call's statement have no set form, so running it once per item is
 * the only way: `KILL <id>` ends one session and takes exactly one id. Read
 * from the first string or template argument's opening text, so a statement
 * that splices its id (`KILL ${row.id}`) still counts.
 *
 * @param call The query call.
 * @param adapter The file's language adapter.
 * @param sourceCode The file's source.
 * @returns True for a statement with no form that covers many items.
 */
export function statementHasNoSetForm(call: ASTNode, adapter: LanguageAdapter, sourceCode: string): boolean {
  const statement = adapter.callArguments(call).find((a) => adapter.isStringLiteral(a) || adapter.isTemplateLiteral(a));
  const text = statement ? adapter.getNodeText(statement, sourceCode) : '';
  return /^[`'"]*\s*KILL\b/i.test(text);
}

/** A `?` value standing where a statement names a table. */
const SPLICED_RELATION = /\b(FROM|JOIN|INTO|UPDATE|TABLE)(\s+)\?(?=\s|$|;|\))/gi;

/** The identifiers in a call's arguments (everything but its callee). */
function callArgumentNames(call: ASTNode, adapter: LanguageAdapter, sourceCode: string): Set<string> {
  const callee = getCallExpressionCallee(call, adapter);
  const names = new Set<string>();
  const visit = (__n: ASTNode): void => {
    // Iterative: a deep tree must not overflow the stack. Each node's queued
    // children are visited after it, in the order the body queued them.
    const __stack: [ASTNode][] = [[__n]];
    while (__stack.length > 0) {
      const [n] = __stack.pop() as [ASTNode];
      const __next: [ASTNode][] = [];
      const __queue = (q0: ASTNode): void => { __next.push([q0]); };
      ((): void => {
        if (adapter.isIdentifier(n)) names.add(adapter.getNodeText(n, sourceCode));
        for (const child of adapter.getChildren(n)) __queue(child);
      })();
      for (let i = __next.length - 1; i >= 0; i--) __stack.push(__next[i]);
    }
  };
  for (const child of adapter.getChildren(call)) {
    if (callee && child.range[0] === callee.range[0] && child.range[1] === callee.range[1]) continue;
    visit(child);
  }
  return names;
}
