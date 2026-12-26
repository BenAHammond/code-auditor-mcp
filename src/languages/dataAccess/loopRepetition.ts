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
  const { names: args, allNames, makesCall } = callArguments(call, adapter, sourceCode);
  return loops.map((loop) => {
    const shape = adapter.describeLoop(loop);
    const advancesArgument = [...args].some((name) => shape.writes.has(name));
    return {
      walks: shape.walks,
      endsInExit: shape.endsInExit,
      advancesArgument,
      argumentsVary: makesCall || [...allNames].some((name) => shape.writes.has(name) || shape.binds.has(name)),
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

/**
 * What a call is made from, for asking whether it is the same every pass:
 * - `names`: the identifiers in its arguments, the values a loop can advance;
 * - `allNames`: those and the ones in its callee chain, whose receiver and
 *   chained arguments (`item.load()`, `db.prepare(sql).bind(id)`) vary as much;
 * - `makesCall`: some argument makes a call of its own (`time.Now()`,
 *   `next()`), whose value can differ every pass whatever it names. The calls
 *   that build the chain itself (`db.prepare(sql)` under `.bind(id).first()`)
 *   are not such calls.
 */
function callArguments(call: ASTNode, adapter: LanguageAdapter, sourceCode: string): { names: Set<string>; allNames: Set<string>; makesCall: boolean } {
  const callee = getCallExpressionCallee(call, adapter);
  const spine = calleeSpine(call, adapter);
  const names = new Set<string>();
  const allNames = new Set<string>();
  let makesCall = false;
  const visit = (root: ASTNode, inArguments: boolean): void => {
    // Iterative: a deep tree must not overflow the stack.
    const stack: ASTNode[] = [root];
    while (stack.length > 0) {
      const n = stack.pop() as ASTNode;
      if (adapter.isIdentifier(n)) {
        const name = adapter.getNodeText(n, sourceCode);
        allNames.add(name);
        if (inArguments) names.add(name);
      }
      if (!spine.has(n.range[0] * 1e7 + n.range[1]) && adapter.callTarget(n) !== null) makesCall = true;
      for (const child of adapter.getChildren(n)) stack.push(child);
    }
  };
  for (const child of adapter.getChildren(call)) {
    const isCallee = callee !== null && callee !== undefined && child.range[0] === callee.range[0] && child.range[1] === callee.range[1];
    visit(child, !isCallee);
  }
  return { names, allNames, makesCall };
}

/** The calls a call is chained from, itself included (`db.prepare(sql)` and
 *  `db.prepare(sql).bind(id)` under `….first()`), keyed by their range. */
function calleeSpine(call: ASTNode, adapter: LanguageAdapter): Set<number> {
  const spine = new Set<number>();
  let node: ASTNode | null | undefined = call;
  while (node) {
    if (adapter.callTarget(node) !== null) {
      spine.add(node.range[0] * 1e7 + node.range[1]);
      node = getCallExpressionCallee(node, adapter);
    } else {
      node = adapter.memberAccess(node)?.object ?? null;
    }
  }
  return spine;
}
