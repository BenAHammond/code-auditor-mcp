/**
 * The SQL a Go database call carries: written in the call, built by
 * concatenation or `fmt.Sprintf`, held in a variable, or named by a package
 * `const`. Read through Go's `DataAccessSyntax` (`go/dataAccessSyntax.ts`).
 */
import type { ASTNode, LanguageAdapter } from '../types.js';
import type { GoResolutionEnv } from './goResolution.js';
import { goBuiltSqlTemplate, goBuiltSqlText, goSqlArgument, goSqlArgumentValues, goNameValues } from './goSqlSafety.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { extractStaticSql, stripSqlQuotes } from '../provenance/sqlLiteral.js';

/** A Go call's SQL argument as a template whose sibling-file names are kept
 *  as marks (`goBuiltSqlTemplate`), for the corpus stage to fill from the
 *  package's constants. Null when it names nothing from a sibling file.
 *
 * @param node - the Go call node carrying the SQL argument
 * @param adapter - the language adapter used to read the node type
 * @returns the template, or null
 */
export function extractGoSqlTemplate(node: ASTNode, adapter: LanguageAdapter): string | null {
  if (adapter.callTarget(node) === null) return null;
  const sqlArg = goSqlArgument(getRawNode(node));
  return sqlArg ? goBuiltSqlTemplate(sqlArg) : null;
}

/**
 * The source span of the one statement a Go database call runs through a
 * variable (`q := "SELECT …"` then `db.QueryRowContext(ctx, q, id)`): the
 * assigned value the call's SQL argument resolves to. Null when the call's SQL
 * is written in the call, or the variable is not assigned exactly once.
 *
 * The call reads that statement as its own (`extractGoStaticSql`), so the
 * assignment holding it is the same statement, not a second site.
 * @param node - a candidate node
 * @param adapter - the file's language adapter
 * @returns the held value's `[start, end)` source offsets, or null
 */
export function goHeldSqlSpan(node: ASTNode, adapter: LanguageAdapter): readonly [number, number] | null {
  if (adapter.callTarget(node) === null) return null;
  const sqlArg = goSqlArgument(getRawNode(node));
  const values = sqlArg?.type === 'identifier' ? goNameValues(sqlArg) : null;
  if (values?.length !== 1 || goBuiltSqlText(values[0]) === null) return null;
  return [values[0].startIndex, values[0].startIndex + values[0].text.length];
}

/** Every SQL text a Go database call may send through a variable it names
 *  (`q := "SELECT … ?"` then `q = q + " AND b = '" + b + "'"`), joined: the
 *  evidence that the call carries SQL when the variable holds more than one
 *  value, so {@link extractGoStaticSql} reads no single statement. Null for a
 *  call that does not pass a variable, or a non-Go node.
 *
 * @param node - the Go call node
 * @param adapter - the language adapter
 * @returns the joined texts of the variable's values, or null
 */
export function extractGoSentSqlText(node: ASTNode, adapter: LanguageAdapter): string | null {
  if (adapter.callTarget(node) === null) return null;
  const { values, name } = goSqlArgumentValues(getRawNode(node));
  return name !== null && values.length > 0 ? values.map((v) => v.text).join(' ') : null;
}

/** The static SQL argument of a Go call, resolving a sqlc-generated package-level
 *  const identifier (`q.db.QueryContext(ctx, getAllUsers)` where `getAllUsers` is
 *  `const getAllUsers = `-- name: GetAllUsers :many\nSELECT …``) to its literal.
 *  The literal path is {@link extractStaticSql} (already ctx-first); this adds the
 *  one Go-only step — an identifier argument resolved through the file's `const`
 *  bindings — so sqlc's SQL reaches the parser instead of surfacing `cannot-fire`.
 *  Returns null when the call carries no static SQL (a ctx/options-only argument
 *  list, or an identifier that is not a const literal).
 *
 * @param node - the Go call node carrying the SQL argument
 * @param adapter - the language adapter used to read children and text
 * @param sourceCode - the file source text for reading node text
 * @param goEnv - the Go resolution environment holding the file's const bindings
 * @returns the static SQL text (const literal resolved), or null when none
 */
export function extractGoStaticSql(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  goEnv: GoResolutionEnv | undefined,
): string | null {
  const literal = extractStaticSql(node, adapter, sourceCode);
  if (literal !== null) return literal;
  // SQL built by concatenation or fmt.Sprintf: its literal text, values as `?`.
  if (adapter.callTarget(node) !== null) {
    const sqlArg = goSqlArgument(getRawNode(node));
    const built = sqlArg ? goBuiltSqlText(sqlArg) : null;
    if (built !== null) return built;
    // A variable holding one statement (`query := fmt.Sprintf(…)`, `q := "…"`)
    // is read as that statement, as if it were written in the call.
    const values = sqlArg?.type === 'identifier' ? goNameValues(sqlArg) : null;
    const held = values?.length === 1 ? goBuiltSqlText(values[0]) : null;
    if (held !== null) return held;
  }
  if (!goEnv) return null;
  for (const arg of adapter.callArguments(node)) {
    if (!adapter.isIdentifier(arg)) continue; // ctx/options/other — skip
    const name = adapter.getNodeText(arg, sourceCode);
    if (!name) continue;
    const binding = goEnv.bindings.get(name);
    if (binding?.kind !== 'const' || !binding.value) continue;
    const v = binding.value;
    if (v.type === 'interpreted_string_literal' || v.type === 'raw_string_literal') {
      return stripSqlQuotes(v.text, { raw: v.type === 'raw_string_literal' });
    }
  }
  return null;
}
