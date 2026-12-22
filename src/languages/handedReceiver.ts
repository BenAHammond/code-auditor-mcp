/**
 * Does a call chain's receiver root (`tx` in `tx.insert(t).values(v)` or
 * `tx.ExecContext(ctx, q)`) run in a transaction its caller opened? The root
 * must be handed to the enclosing function (see LanguageAdapter.handedHandle),
 * the method called on it directly, and the handle a transaction: its declared
 * type names one (`*sql.Tx`, `Knex.Transaction`, `PgTransaction`), or, when the
 * type does not (`DB`, none), its own name does (`tx`, `trx`). A handed database
 * (`db: D1Database`, `sql: SqlStorage`) is not a transaction.
 */
import type { ASTNode, LanguageAdapter } from './types.js';

/** Syntax that can lead a chain without being its receiver. */
const LEADING_NOISE = new Set(['await', '(', 'comment']);

/** Member access in either grammar: `tx.insert` (TS) or `tx.ExecContext` (Go). */
const MEMBER_ACCESS = new Set(['member_expression', 'selector_expression']);

/** The words that name a transaction in a type or a variable. */
const TRANSACTION_WORDS = new Set(['tx', 'trx', 'txn', 'transaction']);

/** `PgTransaction` → pg, transaction; `*sql.Tx` → sql, tx; `trx_handle` → trx, handle. */
function words(text: string): string[] {
  return (text.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+/g) ?? []).map((w) => w.toLowerCase());
}

/** Does this type or name text name a transaction? */
function namesTransaction(text: string | null): boolean {
  return !!text && words(text).some((w) => TRANSACTION_WORDS.has(w));
}

/**
 * Is `root` the direct receiver of a method call (`tx.insert(…)`)? A handle
 * reached through fields of what was handed (`c.env.DB.prepare(…)` in a
 * request handler) is a database the handler looked up, not a transaction
 * its caller opened.
 */
function calledDirectlyOn(root: ASTNode): boolean {
  const access = root.parent;
  return !!access && MEMBER_ACCESS.has(access.type) && access.parent?.type === 'call_expression';
}

/**
 * @param node - A call, or a member/selector expression, whose leftmost identifier is the receiver root.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The source text.
 * @returns True when the root is a transaction handle the enclosing function was handed.
 */
export function chainRootInTransaction(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): boolean {
  if (!adapter.handedHandle) return false;
  let root: ASTNode | undefined = node;
  while (root && root.type !== 'identifier') {
    root = adapter.getChildren(root).find((c) => !LEADING_NOISE.has(c.type));
  }
  if (!root || !calledDirectlyOn(root)) return false;
  const binding = adapter.handedHandle(root, sourceCode);
  if (!binding) return false;
  return namesTransaction(binding.typeText) || namesTransaction(adapter.getNodeText(root, sourceCode));
}
