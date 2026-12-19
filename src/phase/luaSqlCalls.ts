/**
 * The `lua-sql-calls` producer: one reading per Lua `<receiver>:query(sql)` /
 * `<receiver>:execute(sql)` call whose SQL argument reads as SQL.
 *
 * The SQL argument is read into ordered pieces within its function: string
 * literals, `..` concatenation, a local's assignments, `table.concat(t, sep)`
 * over a local table constructor plus `insert(t, x)` / `table.insert(t, x)`
 * appends, `concat { ... }` over an inline table, and `string.format` (`fmt`)
 * with its `%s` arguments in place. An escaping call (`escape_literal`, `escape_identifier`,
 * `quote_sql_str`, …) or `tonumber(x)` is a safe piece; anything else that is
 * not literal is a raw piece.
 *
 * A raw piece is an injection when it sits inside a quote the literal text
 * opened by hand (`name = '" .. v .. "'`, `LISTEN "' .. ch .. '"`): the value
 * is quoted instead of escaped, whatever its source. An unquoted raw piece is
 * an injection when it derives from a parameter of the enclosing function
 * other than `self` (object state), following locals. So the escaped form
 * (`"name = " .. self:escape_literal(v)`) and a column list read from object
 * state (`"SELECT " .. self.cols .. " FROM t"`) stay clean.
 *
 * The receiver is never resolved: the call counts as a query when its literal
 * text, with each non-literal piece as `?`, is SQL evidence (the same test the
 * TypeScript fold applies to a SQL argument). The tree dies with the file; the
 * rule reads only this data.
 */

import type { AstFile, LuaSqlCallFact } from './types.js';
import type { ASTNode } from '../languages/types.js';
import { walkAST, getNodeText } from '../languages/adapterBridge.js';
import { isSqlEvidence, DEFAULT_SQL_DIALECT } from '../languages/sql/sqlAst.js';

const QUERY_METHODS = new Set(['query', 'execute']);
const ESCAPE_CALLS = new Set([
  'escape_literal', 'escape_identifier', 'quote_sql_str', 'quote_literal', 'quote_ident',
  'escape_string', 'escape', 'tonumber',
  // pgmoon.arrays / pgmoon.json: each element (or the JSON text) goes through escape_literal.
  'encode_array', 'encode_json',
]);
const FUNCTIONS = new Set(['function_declaration', 'function_definition']);
const PUNCTUATION = new Set(['(', ')', ',', '{', '}', ';']);
const MAX_DEPTH = 8;

/** One ordered piece of a SQL argument. */
type Piece = { kind: 'lit'; text: string } | { kind: 'safe' } | { kind: 'raw'; node: ASTNode };

/** The scope a SQL argument is read in: its function (or the chunk) and that function's parameters. */
type Scope = { body: ASTNode; chunk: ASTNode; params: Set<string>; source: string };

/** The value children of a node, punctuation dropped. */
function values(node: ASTNode | undefined): ASTNode[] {
  return (node?.children ?? []).filter((c) => !PUNCTUATION.has(c.type));
}

/** The called name: the last identifier of an identifier, dot or method callee. */
function calleeName(call: ASTNode, source: string): string | null {
  const callee = call.children?.[0];
  if (!callee) return null;
  if (callee.type === 'identifier') return getNodeText(callee, source);
  const last = [...(callee.children ?? [])].reverse().find((c) => c.type === 'identifier');
  return last ? getNodeText(last, source) : null;
}

/** The full dotted callee text (`table.concat`, `self:escape_literal`). */
function calleeText(call: ASTNode, source: string): string {
  const callee = call.children?.[0];
  return callee ? getNodeText(callee, source) : '';
}

/** The library functions the reader understands, by what they do. */
type LibraryCall = 'format' | 'concat' | 'insert' | 'escape';

const LIBRARY: Record<string, LibraryCall> = {
  'string.format': 'format', fmt: 'format', format: 'format',
  'table.concat': 'concat', concat: 'concat',
  'table.insert': 'insert', insert: 'insert',
};

/**
 * What a call does, if it is a library builder or an escape: the callee itself
 * (`string.format`, `self:escape_literal`), or a chunk-level alias of one
 * (`local string_format = string.format`, `local quote = ngx.quote_sql_str`).
 */
function libraryCall(call: ASTNode, scope: Scope): LibraryCall | null {
  const src = scope.source;
  const name = calleeName(call, src);
  if (name && ESCAPE_CALLS.has(name)) return 'escape';
  const text = calleeText(call, src);
  if (LIBRARY[text]) return LIBRARY[text];
  const callee = call.children?.[0];
  if (callee?.type !== 'identifier') return null;
  for (const def of assignmentsOf(text, scope.chunk, Number.MAX_SAFE_INTEGER, src)) {
    const target = getNodeText(def, src);
    if (LIBRARY[target] && target.includes('.')) return LIBRARY[target];
    const last = target.split(/[.:]/).pop() ?? '';
    if (def.type !== 'function_call' && ESCAPE_CALLS.has(last)) return 'escape';
  }
  return null;
}

/** A string literal's contents, without its delimiters. */
function stringText(node: ASTNode, source: string): string {
  const content = node.children?.find((c) => c.type === 'string_content');
  if (!content) return '';
  const text = getNodeText(content, source);
  // A long string `[[…]]` has no escapes; a quoted one decodes its common ones.
  if (getNodeText(node, source).startsWith('[')) return text;
  return text.replace(/\\([ntr\\"'])/g, (_, c: string) => ({ n: '\n', t: '\t', r: '\r' } as Record<string, string>)[c] ?? c);
}

/** The assignments to `name` inside `scope` that end before `before`, in source order. */
function assignmentsOf(name: string, scope: ASTNode, before: number, source: string): ASTNode[] {
  const out: ASTNode[] = [];
  walkAST(scope, (n) => {
    if (n.type !== 'assignment_statement' || n.range[1] > before) return;
    const targets = values(n.children?.find((c) => c.type === 'variable_list'));
    const exprs = values(n.children?.find((c) => c.type === 'expression_list'));
    targets.forEach((t, i) => {
      if (t.type === 'identifier' && getNodeText(t, source) === name && exprs[i]) out.push(exprs[i]);
    });
  });
  return out;
}

/** The pieces a local table accumulates: its constructor's fields, then each `insert(t, x)` before `before`. */
function tablePieces(name: string, scope: Scope, before: number, depth: number, seen: Set<ASTNode>): Piece[][] {
  const items: Piece[][] = [];
  for (const value of assignmentsOf(name, scope.body, before, scope.source)) {
    if (value.type !== 'table_constructor') return [[{ kind: 'raw', node: value }]];
    for (const field of values(value)) {
      const v = values(field)[0];
      if (v) items.push(read(v, scope, before, depth + 1, seen));
    }
  }
  // Appends, in source order: `insert(t, x)` (or an alias of table.insert) and
  // index assignments `t[i] = x`.
  const appends: ASTNode[] = [];
  walkAST(scope.body, (n) => {
    if (n.range[1] > before) return;
    if (n.type === 'function_call' && libraryCall(n, scope) === 'insert') {
      const args = values(n.children?.find((c) => c.type === 'arguments'));
      if (args.length === 2 && args[0].type === 'identifier' && getNodeText(args[0], scope.source) === name) appends.push(args[1]);
    } else if (n.type === 'assignment_statement') {
      const targets = values(n.children?.find((c) => c.type === 'variable_list'));
      const exprs = values(n.children?.find((c) => c.type === 'expression_list'));
      targets.forEach((t, i) => {
        const base = t.type === 'bracket_index_expression' ? t.children?.[0] : undefined;
        if (base?.type === 'identifier' && getNodeText(base, scope.source) === name && exprs[i]) appends.push(exprs[i]);
      });
    }
  });
  appends.sort((a, b) => a.range[0] - b.range[0]);
  for (const value of appends) items.push(read(value, scope, before, depth + 1, seen));
  return items;
}

/** The statement list of a scope: a function's `block`, or the chunk itself. */
function bodyBlock(scope: Scope): ASTNode | undefined {
  return scope.body === scope.chunk ? scope.chunk : scope.body.children?.find((c) => c.type === 'block');
}

/** Whether `statement` (a direct child of a block) assigns `name`. */
function assignsName(statement: ASTNode, name: string, source: string): boolean {
  const assignment = statement.type === 'variable_declaration'
    ? statement.children?.find((c) => c.type === 'assignment_statement')
    : statement.type === 'assignment_statement' ? statement : undefined;
  const targets = values(assignment?.children?.find((c) => c.type === 'variable_list'));
  return targets.some((t) => t.type === 'identifier' && getNodeText(t, source) === name);
}

/**
 * Whether every path through `block`, up to `before`, assigns `name`: a direct
 * assignment, or an `if` whose every branch (with an `else`) does.
 */
function assignedOnEveryPath(block: ASTNode | undefined, name: string, before: number, source: string): boolean {
  for (const statement of block?.children ?? []) {
    if (statement.range[1] > before) break;
    if (assignsName(statement, name, source)) return true;
    if (statement.type !== 'if_statement') continue;
    const kids = statement.children ?? [];
    const branches = [
      kids.find((c) => c.type === 'block'),
      ...kids.filter((c) => c.type === 'elseif_statement' || c.type === 'else_statement').map((c) => c.children?.find((b) => b.type === 'block')),
    ];
    const hasElse = kids.some((c) => c.type === 'else_statement');
    if (hasElse && branches.every((b) => b !== undefined && assignedOnEveryPath(b, name, before, source))) return true;
  }
  return false;
}

/** Numeric format directives: they render a number, which carries no SQL. */
const NUMERIC_DIRECTIVES = new Set(['d', 'i', 'u', 'f', 'g', 'e', 'x', 'X', 'o', 'c', 'a', 'A', 'E', 'G']);

/**
 * `string.format(fmt, ...)` as pieces: the format's literal text, each `%s`
 * replaced by its argument's pieces, numeric directives safe, `%%` a `%`. A
 * format that is not literal text is a raw piece.
 */
function formatPieces(args: ASTNode[], scope: Scope, before: number, depth: number, seen: Set<ASTNode>, call: ASTNode): Piece[] {
  const format = args[0] ? read(args[0], scope, before, depth + 1, seen) : [];
  if (format.length === 0 || format.some((p) => p.kind !== 'lit')) return [{ kind: 'raw', node: call }];
  const text = format.map((p) => (p as { text: string }).text).join('');
  const out: Piece[] = [];
  let arg = 1;
  let literal = '';
  const directive = /%([-+ #0]*\d*(?:\.\d+)?)([a-zA-Z%])/g;
  let last = 0;
  for (let m = directive.exec(text); m !== null; m = directive.exec(text)) {
    literal += text.slice(last, m.index);
    last = m.index + m[0].length;
    if (m[2] === '%') { literal += '%'; continue; }
    if (literal) out.push({ kind: 'lit', text: literal });
    literal = '';
    const value = args[arg++];
    if (NUMERIC_DIRECTIVES.has(m[2])) out.push({ kind: 'safe' });
    else out.push(...(value ? read(value, scope, before, depth + 1, seen, true) : [{ kind: 'raw' as const, node: call }]));
  }
  literal += text.slice(last);
  if (literal) out.push({ kind: 'lit', text: literal });
  return out;
}

/**
 * Read an expression into ordered SQL pieces.
 * @param node - The expression.
 * @param scope - Its function scope.
 * @param before - Only assignments ending before this offset count.
 * @param depth - Recursion depth, bounded by MAX_DEPTH.
 * @param seen - Nodes already being read (cycle guard).
 * @param operand - The node is an operand of `..`: a local it names is spliced
 *   into the SQL here, so its raw pieces are placed at this use, not at the
 *   local's definition.
 * @returns The pieces, in order.
 */
function read(node: ASTNode, scope: Scope, before: number, depth: number, seen: Set<ASTNode>, operand = false): Piece[] {
  if (depth > MAX_DEPTH || seen.has(node)) return [{ kind: 'raw', node }];
  const src = scope.source;
  switch (node.type) {
    case 'string':
      return [{ kind: 'lit', text: stringText(node, src) }];
    case 'number':
    case 'true':
    case 'false':
    case 'nil':
      return [{ kind: 'lit', text: getNodeText(node, src) }];
    case 'parenthesized_expression':
      return values(node)[0] ? read(values(node)[0], scope, before, depth + 1, seen, operand) : [{ kind: 'raw', node }];
    case 'binary_expression': {
      // The adapter keeps named children only: the operator is the source text
      // between the two operands.
      const operands = values(node);
      const left = operands[0];
      const right = operands[operands.length - 1];
      if (!left || !right || left === right) return [{ kind: 'safe' }];
      if (src.slice(left.range[1], right.range[0]).trim() === '..') {
        return [...read(left, scope, before, depth + 1, seen, true), ...read(right, scope, before, depth + 1, seen, true)];
      }
      // Arithmetic and comparison yield numbers or booleans, which carry no SQL.
      return [{ kind: 'safe' }];
    }
    case 'unary_expression':
      return [{ kind: 'safe' }];
    case 'function_call': {
      const library = libraryCall(node, scope);
      if (library === 'escape') return [{ kind: 'safe' }];
      const args = values(node.children?.find((c) => c.type === 'arguments'));
      if (library === 'concat') {
        const sep = args[1] ? read(args[1], scope, before, depth + 1, seen) : [];
        let items: Piece[][];
        if (args[0]?.type === 'identifier') {
          items = tablePieces(getNodeText(args[0], src), scope, before, depth, new Set([...seen, node]));
        } else if (args[0]?.type === 'table_constructor') {
          // `concat { "SET SCHEMA ", schema, ";" }`: the fields, in order.
          items = values(args[0]).flatMap((field) => {
            const v = values(field)[0];
            return v ? [read(v, scope, before, depth + 1, seen, true)] : [];
          });
        } else {
          return [{ kind: 'raw', node }];
        }
        return items.flatMap((item, i) => (i === 0 ? item : [...sep, ...item]));
      }
      if (library === 'format') return formatPieces(args, scope, before, depth, seen, node);
      return [{ kind: 'raw', node }];
    }
    case 'identifier': {
      const name = getNodeText(node, src);
      const param = scope.params.has(name);
      // Only assignments that end before this use: `local sql = concat { …, sql, … }`
      // reads the earlier `sql`, not its own definition.
      const cut = Math.min(before, node.range[0]);
      const local = assignmentsOf(name, scope.body, cut, src);
      const defs = local.length > 0 || param ? local : assignmentsOf(name, scope.chunk, cut, src);
      if (defs.length === 0) return [{ kind: 'raw', node }];
      const next = new Set([...seen, node]);
      // Several assignments (branches): the SQL is the last one's shape, but any
      // raw piece in any of them stands. A parameter keeps its caller's value on
      // any path that does not reassign it.
      const readings = defs.map((d) => read(d, scope, cut, depth + 1, next));
      if (param && !assignedOnEveryPath(bodyBlock(scope), name, cut, src)) readings.unshift([{ kind: 'raw', node }]);
      const raw = readings.flat().filter((p) => p.kind === 'raw');
      const pieces = raw.length > 0 && readings[readings.length - 1].every((p) => p.kind !== 'raw')
        ? [...readings[readings.length - 1], ...raw]
        : readings[readings.length - 1];
      return operand ? pieces.map((p) => (p.kind === 'raw' ? { kind: 'raw', node } : p)) : pieces;
    }
    default:
      return [{ kind: 'raw', node }];
  }
}

/** Whether `node` reads a non-`self` parameter of the scope, directly or through its locals. */
function tainted(node: ASTNode, scope: Scope, before: number, depth: number, seen: Set<ASTNode>): boolean {
  if (depth > MAX_DEPTH) return false;
  // An escaping call's result is safe whatever it was given.
  if (node.type === 'function_call' && libraryCall(node, scope) === 'escape') return false;
  if (node.type === 'identifier') {
    const name = getNodeText(node, scope.source);
    if (name === 'self') return false;
    if (scope.params.has(name)) return true;
    if (seen.has(node)) return false;
    const next = new Set([...seen, node]);
    const cut = Math.min(before, node.range[0]);
    return assignmentsOf(name, scope.body, cut, scope.source).some((def) => tainted(def, scope, cut, depth + 1, next));
  }
  // A field read (`opts.id`, `row[1]`) derives from its base, never its key name.
  if (node.type === 'dot_index_expression' || node.type === 'method_index_expression') {
    return node.children?.[0] ? tainted(node.children[0], scope, before, depth + 1, seen) : false;
  }
  return (node.children ?? []).some((c) => tainted(c, scope, before, depth + 1, seen));
}

/** Whether each raw piece sits inside a quote the literal text opened (`'` or `"`). */
function quotedRaw(pieces: Piece[]): boolean[] {
  let quote: string | null = null;
  return pieces.map((p) => {
    if (p.kind === 'lit') {
      for (const ch of p.text) {
        if (quote === null && (ch === "'" || ch === '"')) quote = ch;
        else if (ch === quote) quote = null;
      }
      return false;
    }
    return p.kind === 'raw' && quote !== null;
  });
}

/**
 * Whether each raw piece starts a statement: nothing but `;`-ended text before
 * it. Such a piece is SQL handed in whole (a migration's `up_sql` wrapped in
 * BEGIN…COMMIT), not a value spliced into a statement, so it is judged where
 * that SQL is built, not here.
 */
function statementStarts(pieces: Piece[]): boolean[] {
  let prefix = '';
  return pieces.map((p) => {
    const starts = p.kind === 'raw' && (prefix.trim() === '' || prefix.trimEnd().endsWith(';'));
    prefix += p.kind === 'lit' ? p.text : '?';
    return starts;
  });
}

/** SQL evidence for a whole text, or for any statement of a `;`-separated batch
 *  (`BEGIN; INSERT …; COMMIT;`), whose lead word alone is not evidence. */
function isSqlText(text: string): boolean {
  if (isSqlEvidence(text, DEFAULT_SQL_DIALECT)) return true;
  const statements = text.split(';').map((s) => s.trim()).filter(Boolean);
  return statements.length > 1 && statements.some((s) => isSqlEvidence(s, DEFAULT_SQL_DIALECT));
}

/** The innermost function containing `node`, else the chunk. */
function scopeOf(node: ASTNode, functions: ASTNode[], chunk: ASTNode, source: string): Scope {
  let fn: ASTNode | undefined;
  for (const f of functions) {
    if (f.range[0] <= node.range[0] && node.range[1] <= f.range[1] && (!fn || f.range[0] >= fn.range[0])) fn = f;
  }
  const params = new Set<string>();
  const list = fn?.children?.find((c) => c.type === 'parameters');
  for (const p of values(list)) if (p.type === 'identifier') params.add(getNodeText(p, source));
  // A `function T:m(...)` method has an implicit `self`.
  if (fn && fn.children?.some((c) => c.type === 'method_index_expression')) params.add('self');
  return { body: fn ?? chunk, chunk, params, source };
}

/** The enclosing function's name, as the rule's finding symbol. */
function functionName(scope: Scope, source: string): string {
  if (scope.body === scope.chunk) return 'top-level';
  const name = scope.body.children?.find((c) => c.type === 'identifier' || c.type === 'method_index_expression' || c.type === 'dot_index_expression');
  return name ? getNodeText(name, source) : '<anonymous>';
}

/**
 * Project one parsed Lua file's query calls.
 * @param file - The parsed `.lua` file.
 * @returns One fact per query call whose SQL argument reads as SQL.
 */
export function extractLuaSqlCalls(file: AstFile): LuaSqlCallFact[] {
  const source = file.source;
  const chunk = file.ast.root;
  const functions: ASTNode[] = [];
  walkAST(chunk, (n) => { if (FUNCTIONS.has(n.type)) functions.push(n); });
  const out: LuaSqlCallFact[] = [];
  walkAST(chunk, (call) => {
    if (call.type !== 'function_call') return;
    const callee = call.children?.[0];
    if (callee?.type !== 'method_index_expression') return;
    const method = calleeName(call, source);
    if (!method || !QUERY_METHODS.has(method)) return;
    const sql = values(call.children?.find((c) => c.type === 'arguments'))[0];
    if (!sql) return;
    const scope = scopeOf(call, functions, chunk, source);
    const pieces = read(sql, scope, call.range[0], 0, new Set());
    const text = pieces.map((p) => (p.kind === 'lit' ? p.text : '?')).join('');
    if (!pieces.some((p) => p.kind === 'lit') || !isSqlText(text)) return;
    const quoted = quotedRaw(pieces);
    const starts = statementStarts(pieces);
    const valueLines = [...new Set(pieces.flatMap((p, i) =>
      p.kind === 'raw' && (quoted[i] || (!starts[i] && tainted(p.node, scope, call.range[0], 0, new Set()))) ? [p.node.location.start.line] : []))].sort((a, b) => a - b);
    const receiverNode = callee.children?.[0];
    out.push({
      file: file.file,
      line: call.location.start.line,
      column: call.location.start.column,
      method,
      receiver: receiverNode ? getNodeText(receiverNode, source) : '',
      enclosingFunction: functionName(scope, source),
      sqlText: text,
      injected: valueLines.length > 0,
      valueLines,
    });
  });
  return out;
}
