/**
 * The `go-sql-wrappers` producer: SQL that reaches a Go database call through
 * a helper's parameter.
 *
 * A function that hands one of its parameters to a database call as the SQL
 * (`func getChat(query string) { … DB.Query(query) … }`) is a wrapper: its
 * callers choose the SQL, so the query call itself has nothing to judge. Each
 * other call passing an argument that reads as built SQL is judged where that
 * SQL is built, and the `sql-injection-risk` rule joins the two by name and
 * argument position within the package (as `lua-sql-calls` does for Lua).
 */

import type { ReaderFile } from '../readerFile.js';
import { dirname } from 'node:path';
import type { GoSqlWrapperFact } from '../../facts/sql.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { DEFAULT_SQL_DIALECT, isSqlEvidence } from '../sql/sqlAst.js';
import {
  goBuiltSqlText,
  goNameValues,
  goSqlArgument,
  goSqlPackageNames,
  isGoSafeSqlExpression,
  isGoStringConcatenation,
  type GoSyntaxNode,
} from './goSqlSafety.js';
import { isGoStringLiteral, unparen } from './goSyntax.js';

/** A Go database call by method name (database/sql's and pgx's). */
const GO_DB_CALL = /(?:^|\.)(?:Query|QueryRow|Exec)(?:Context)?$/;

const FUNCTIONS = new Set(['function_declaration', 'method_declaration']);

/** The 1-based line a node starts on. */
function lineOf(source: string, n: GoSyntaxNode): number {
  let line = 1;
  for (let i = source.indexOf('\n'); i !== -1 && i < n.startIndex; i = source.indexOf('\n', i + 1)) line++;
  return line;
}

/** The 1-based column a node starts at. */
function columnOf(source: string, n: GoSyntaxNode): number {
  return n.startIndex - source.lastIndexOf('\n', n.startIndex - 1);
}

/** The parameter names of a function or method, in argument order. */
function parameterNames(fn: GoSyntaxNode): string[] {
  const names: string[] = [];
  for (const p of fn.childForFieldName('parameters')?.namedChildren ?? []) {
    if (p.type !== 'parameter_declaration') continue;
    const ids = p.namedChildren.filter((c) => c.type === 'identifier');
    if (ids.length === 0) names.push('');
    for (const id of ids) names.push(id.text);
  }
  return names;
}

/** Is `name` assigned anywhere in `fn` (then it no longer holds the caller's value alone)? */
function reassigned(fn: GoSyntaxNode, name: string): boolean {
  let found = false;
  const visit = (n: GoSyntaxNode): void => {
    if (found) return;
    if (n.type === 'assignment_statement' || n.type === 'short_var_declaration') {
      if (n.childForFieldName('left')?.namedChildren.some((l) => l.text === name)) found = true;
    }
    for (const c of n.namedChildren) visit(c);
  };
  visit(fn.childForFieldName('body') ?? fn);
  return found;
}

/** The called name: `getChat` for `getChat(…)`, `getChat` for `r.getChat(…)`. */
function calleeName(call: GoSyntaxNode): string | null {
  const callee = call.childForFieldName('function');
  if (callee?.type === 'identifier') return callee.text;
  if (callee?.type === 'selector_expression') return callee.childForFieldName('field')?.text ?? null;
  return null;
}

/** Built SQL: a concatenation, or `fmt.Sprintf` with a literal format. */
function isBuiltSql(n: GoSyntaxNode): boolean {
  if (isGoStringConcatenation(n)) return true;
  if (n.type !== 'call_expression' || n.childForFieldName('function')?.text !== 'fmt.Sprintf') return false;
  const args = n.childForFieldName('arguments')?.namedChildren ?? [];
  return args.length > 1 && isGoStringLiteral(args[0]);
}

/** The enclosing function's name, or `top-level`. */
function enclosingName(n: GoSyntaxNode): string {
  for (let p = n.parent; p; p = p.parent) {
    if (FUNCTIONS.has(p.type)) return p.childForFieldName('name')?.text ?? 'top-level';
  }
  return 'top-level';
}

/**
 * Judge one argument: the values it stands for (itself, or every value
 * assigned to the variable it names) that read as SQL, literal or built. Null
 * when none does. A value is injected when it is not proven value-free here and no
 * sibling-file constant could prove it (see {@link goSqlPackageNames}); a
 * value that only a package fact could clear is left clean.
 */
function judgeArgument(arg: GoSyntaxNode, source: string): { injected: boolean; valueLines: number[] } | null {
  const a = unparen(arg);
  const values = a.type === 'identifier' ? goNameValues(a) ?? [] : [a];
  const sql = values.map(unparen).filter((v) => (isBuiltSql(v) || isGoStringLiteral(v)) && isSqlEvidence(goBuiltSqlText(v) ?? '', DEFAULT_SQL_DIALECT));
  if (sql.length === 0) return null;
  // A literal is SQL with nothing spliced in: judged, and clean.
  const built = sql.filter(isBuiltSql);
  const valueLines = built
    .filter((v) => !isGoSafeSqlExpression(v) && goSqlPackageNames(v) === null)
    .map((v) => lineOf(source, v));
  return { injected: valueLines.length > 0, valueLines: [...new Set(valueLines)].sort((x, y) => x - y) };
}

/**
 * Project one parsed Go file's SQL wrappers and the calls that may feed them.
 *
 * @param file - The parsed `.go` file.
 * @returns Wrappers (a function handing a parameter to a database call as
 *   its SQL) and wrapper calls (a call passing built SQL), judged.
 */
export function extractGoSqlWrappers(file: ReaderFile): GoSqlWrapperFact[] {
  const source = file.source;
  const out: GoSqlWrapperFact[] = [];
  const visit = (n: GoSyntaxNode): void => {
    if (n.type === 'call_expression') {
      const callee = n.childForFieldName('function');
      if (callee?.type === 'selector_expression' && GO_DB_CALL.test(callee.text)) {
        const sql = goSqlArgument(n);
        const param = sql ? unparen(sql) : null;
        let fn: GoSyntaxNode | null = n.parent;
        while (fn && !FUNCTIONS.has(fn.type) && fn.type !== 'func_literal') fn = fn.parent;
        if (param?.type === 'identifier' && fn && FUNCTIONS.has(fn.type)) {
          const index = parameterNames(fn).indexOf(param.text);
          const name = fn.childForFieldName('name')?.text;
          if (index >= 0 && name && !reassigned(fn, param.text)) {
            out.push({ kind: 'wrapper', file: file.file, scope: dirname(file.file), line: lineOf(source, n), name, paramIndex: index });
          }
        }
      } else {
        const name = calleeName(n);
        const args = n.childForFieldName('arguments')?.namedChildren ?? [];
        if (name && !/^(?:fmt|strings|errors|log)$/.test(callee?.childForFieldName('operand')?.text ?? '')) {
          args.forEach((arg, argIndex) => {
            const judged = judgeArgument(arg, source);
            if (!judged) return;
            out.push({
              kind: 'wrapper-call',
              file: file.file,
              scope: dirname(file.file),
              line: lineOf(source, n),
              column: columnOf(source, n),
              callee: name,
              argIndex,
              enclosingFunction: enclosingName(n),
              injected: judged.injected,
              valueLines: judged.valueLines,
            });
          });
        }
      }
    }
    for (const c of n.namedChildren) visit(c);
  };
  visit(getRawNode(file.ast.root));
  return out;
}
