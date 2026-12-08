/**
 * Lua syntax readings over a tree-sitter-lua tree (grammar:
 * `@tree-sitter-grammars/tree-sitter-lua`, Lua 5.1–5.4 + LuaJIT).
 *
 * Pure functions over raw tree-sitter nodes, shared by every consumer of Lua
 * functions so the audit's `function-index` visitor, the `index sync` scanner
 * (`functionScanner.ts`) and the adapter's `extractFunctions` read one
 * definition of "a Lua function" and cannot drift apart.
 *
 * A Lua function is named by where it is stored, not by a declaration keyword:
 *
 *   | Source                               | Indexed name |
 *   |--------------------------------------|--------------|
 *   | `local function f()`                 | `f`          |
 *   | `function f()`                       | `f`          |
 *   | `function M.f()` / `function a.b.c()`| `M.f`/`a.b.c`|
 *   | `function M:f()`                     | `M:f`        |
 *   | `M.f = function()` / `local f = function()` | `M.f` / `f` |
 *   | `local T = { k = function() end }`   | `T.k`        |
 *
 * Anonymous functions (callbacks passed as arguments, e.g.
 * `frame:SetScript("OnEvent", function … end)`) carry no storage name. They are
 * returned only on request (`{ anonymous: true }`), named `<anonymous>` — the
 * name the TypeScript and Go adapters give one — because a callback is still a
 * function whose complexity and size are read (luacheck reports them too).
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';
import type { SourceLocation } from '../types.js';
import { toSourceLocation } from '../tree-sitter/converter.js';

/** One named Lua function, as every Lua consumer reads it. */
export interface LuaFunctionEntry {
  /** Qualified storage name: `f`, `M.f`, `M:f`, `T.k`. */
  name: string;
  /** The table path before the last `.`/`:` (`M` for `M.f`, `a.b` for `a.b.c`). */
  receiver?: string;
  /** True for the colon form `function M:f()` (implicit `self`). */
  isMethod: boolean;
  /** True for a function with no storage name (`<anonymous>`), e.g. a callback. */
  isAnonymous: boolean;
  /** True for `local function f` / `local f = function`. Non-local functions
   *  are reachable from outside the chunk (globals or table fields), which is
   *  what "exported" means for Lua. */
  isLocal: boolean;
  /** The function node's span (the declaration statement for `function …`,
   *  the `function_definition` for an assigned one). */
  location: SourceLocation;
  /** Declared parameter names, `...` included as written. */
  parameters: string[];
  /** The `---` doc block directly above the function's statement, or null. */
  documentation: string | null;
  /** `@tag text` lines from the doc block (LuaLS/LDoc annotations). */
  docTags: Array<{ tag: string; text: string }>;
  /** Cyclomatic complexity: 1 + decision points in this function's own body. */
  complexity: number;
  /** The function's source text. */
  body: string;
  /** The raw node of the function (declaration or definition). */
  node: TreeSitterNode;
}

/** A Lua syntax error: the first ERROR/MISSING node of a tree, 1-based. */
export interface LuaSyntaxErrorSite {
  line: number;
  column: number;
  message: string;
}

// ---------------------------------------------------------------------------
// Syntax errors
// ---------------------------------------------------------------------------

/** Lua 5.1–5.4 reserved words: never a valid identifier. */
const LUA_KEYWORDS = new Set([
  'and', 'break', 'do', 'else', 'elseif', 'end', 'false', 'for', 'function', 'goto', 'if',
  'in', 'local', 'nil', 'not', 'or', 'repeat', 'return', 'then', 'true', 'until', 'while',
]);

/** One error site candidate: its node and the message naming it. */
function errorSite(n: TreeSitterNode): { node: TreeSitterNode; message: string } | null {
  if (n.isMissing) return { node: n, message: `missing "${n.type}"` };
  if (n.type === 'ERROR') {
    const near = n.text.split('\n')[0].trim().slice(0, 40);
    return { node: n, message: near.length > 0 ? `unexpected "${near}"` : 'syntax error' };
  }
  // tree-sitter-lua's error recovery can lex a reserved word as an identifier
  // (`return x +\n end` reads `end` as the right operand and inserts a MISSING
  // `end` lines later). A reserved word is never an identifier in Lua, so the
  // keyword itself is the site the Lua compiler reports ("near 'end'").
  if (n.type === 'identifier' && LUA_KEYWORDS.has(n.text)) {
    return { node: n, message: `unexpected keyword "${n.text}"` };
  }
  return null;
}

/**
 * The first syntax error in a tree, in source order, or null when the tree has
 * none. Three node shapes mark an error: an ERROR node (text the parser could
 * not fit), a MISSING node (a token it inserted to recover, e.g. an absent
 * `end`), and a reserved word parsed as an identifier during recovery. The
 * earliest one is reported, because tree-sitter places a MISSING token where
 * recovery succeeded, which can be lines after the real mistake. Any of them
 * means the chunk does not compile — Lua rejects the whole chunk at load time.
 *
 * @param root - The tree's root node.
 * @returns The earliest error site (1-based line/column), or null for a clean tree.
 */
export function firstLuaSyntaxError(root: TreeSitterNode): LuaSyntaxErrorSite | null {
  let best: { node: TreeSitterNode; message: string } | null = null;
  const visit = (n: TreeSitterNode): void => {
    // Nothing inside a node that starts after the best site can precede it.
    if (best && n.startIndex > best.node.startIndex) return;
    const site = errorSite(n);
    if (site && (!best || site.node.startIndex < best.node.startIndex)) best = site;
    for (const c of n.children) visit(c);
  };
  visit(root);
  if (!best) return null;
  const b = best as { node: TreeSitterNode; message: string };
  return { line: b.node.startPosition.row + 1, column: b.node.startPosition.column + 1, message: b.message };
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

/**
 * The storage path a variable node spells: `f`, `M.f`, `a.b.c`, `M:f`.
 *
 * @param node - A variable node (identifier / dot / method / bracket index).
 * @returns The path, or null for a computed key (`M[k]`) or any other expression.
 */
export function luaVariablePath(node: TreeSitterNode | null): string | null {
  if (!node) return null;
  switch (node.type) {
    case 'identifier':
      return node.text;
    case 'dot_index_expression': {
      const table = luaVariablePath(node.childForFieldName('table'));
      const field = node.childForFieldName('field');
      return table && field ? `${table}.${field.text}` : null;
    }
    case 'method_index_expression': {
      const table = luaVariablePath(node.childForFieldName('table'));
      const method = node.childForFieldName('method');
      return table && method ? `${table}:${method.text}` : null;
    }
    case 'bracket_index_expression': {
      // `M["f"]` is a literal key and reads as `M.f`; `M[k]` is computed.
      const table = luaVariablePath(node.childForFieldName('table'));
      const field = node.childForFieldName('field');
      const literal = field?.type === 'string' ? field.childForFieldName('content')?.text : undefined;
      return table && literal && /^[A-Za-z_][A-Za-z0-9_]*$/.test(literal) ? `${table}.${literal}` : null;
    }
    default:
      return null;
  }
}

function splitReceiver(name: string): { receiver?: string; isMethod: boolean } {
  const colon = name.lastIndexOf(':');
  if (colon > 0) return { receiver: name.slice(0, colon), isMethod: true };
  const dot = name.lastIndexOf('.');
  if (dot > 0) return { receiver: name.slice(0, dot), isMethod: false };
  return { isMethod: false };
}

/** True when a statement node is introduced by the `local` keyword. */
function startsWithLocal(node: TreeSitterNode): boolean {
  return node.children[0]?.type === 'local';
}

// ---------------------------------------------------------------------------
// Documentation
// ---------------------------------------------------------------------------

/** A comment line that opens a doc block: `---` but not a `----…` rule line. */
function isDocOpener(text: string): boolean {
  return /^---(?!-)/.test(text);
}

/**
 * The `---` documentation block directly above `anchor` (the statement that
 * declares the function). Follows LDoc / LuaLS: a contiguous run of line
 * comments ending on the line just above the statement is documentation iff its
 * first line starts with `---`; plain `--` blocks are commentary, not docs. A
 * comment that trails code on its own line is never part of the block.
 *
 * @param anchor - The declaring statement node.
 * @returns The doc text (comment markers stripped) and its `@tag` lines, or null.
 */
export function luaDocumentation(anchor: TreeSitterNode): { text: string; tags: Array<{ tag: string; text: string }> } | null {
  const block: TreeSitterNode[] = [];
  let expectRow = anchor.startPosition.row - 1;
  let prev = anchor.previousSibling;
  while (prev && prev.type === 'comment' && prev.endPosition.row === expectRow && prev.text.startsWith('--') && !prev.text.startsWith('--[')) {
    const before = prev.previousSibling;
    if (before && before.endPosition.row === prev.startPosition.row) break; // trailing comment
    block.unshift(prev);
    expectRow = prev.startPosition.row - 1;
    prev = before;
  }
  // The block's doc opener is its first `---` line; leading plain `--` lines
  // above it (a section banner, a file header) are not part of the doc.
  const start = block.findIndex((c) => isDocOpener(c.text));
  if (start < 0) return null;
  const lines = block.slice(start).map((c) => c.text.replace(/^-{2,3}\s?/, ''));
  const tags: Array<{ tag: string; text: string }> = [];
  for (const l of lines) {
    const m = /^@(\w+)\s*(.*)$/.exec(l.trim());
    if (m) tags.push({ tag: m[1], text: m[2].trim() });
  }
  const text = lines.join('\n').trim();
  return text.length > 0 ? { text, tags } : null;
}

/**
 * The statement a function's documentation sits above: the declaration itself
 * for `function …`, the assignment (or its `local` declaration) for
 * `x = function`, the table field for `{ k = function }`.
 *
 * @param fn - A `function_declaration` or `function_definition` node.
 * @returns The node whose preceding comments document `fn`.
 */
export function luaDocAnchor(fn: TreeSitterNode): TreeSitterNode {
  if (fn.type !== 'function_definition') return fn;
  const parent = fn.parent;
  if (parent?.type === 'field') return parent;
  if (parent?.type === 'expression_list' && parent.parent?.type === 'assignment_statement') {
    const stmt = parent.parent;
    return stmt.parent?.type === 'variable_declaration' ? stmt.parent : stmt;
  }
  return fn;
}

/**
 * Doc tags grouped by tag name — the `jsDoc.tags` shape the function index
 * stores (`{ param: ['a table', 'b number'], return: ['boolean'] }`).
 *
 * @param tags - The `@tag text` lines of a doc block.
 * @returns The tags grouped by name.
 */
export function luaDocTagRecord(tags: ReadonlyArray<{ tag: string; text: string }>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const t of tags) (out[t.tag] ??= []).push(t.text);
  return out;
}

// ---------------------------------------------------------------------------
// Complexity
// ---------------------------------------------------------------------------

const DECISION_TYPES = new Set([
  'if_statement',
  'elseif_statement',
  'while_statement',
  'repeat_statement',
  'for_statement',
]);

/**
 * Cyclomatic complexity of one function, as luacheck 1.2 (`--max-cyclomatic-
 * complexity`, warning 561) defines it — luacheck is the Lua ecosystem's
 * reference reading, so a developer sees the number their linter shows:
 *
 *   1 + each `if`/`elseif` condition, `while`, `repeat`, numeric and generic
 *   `for`, + each `and`/`or` operator in the function's own expressions.
 *
 * Nested function bodies are their own functions and are not counted here.
 * Two consequences of luacheck's implementation (stages/detect_cyclomatic_
 * complexity.lua over stages/linearize.lua) are followed on purpose:
 *
 *   - an `and`/`or` in an assignment's left-hand side (`t[a and b] = v`) is not
 *     counted — luacheck reads only the right-hand side of a `Set` item;
 *   - an `if`/loop nested inside a `do … end` block is not counted — luacheck's
 *     statement walk has no `Do` arm — while `and`/`or` inside it still are.
 *
 * @param fn - A `function_declaration` or `function_definition` node.
 * @returns The function's cyclomatic complexity (>= 1).
 */
export function luaComplexity(fn: TreeSitterNode): number {
  let count = 1;
  const body = fn.childForFieldName('body');
  if (!body) return count;
  const visit = (n: TreeSitterNode, statementsCount: boolean): void => {
    if (n.type === 'function_definition' || n.type === 'function_declaration') return;
    const counting = statementsCount && n.type !== 'do_statement';
    if (counting && DECISION_TYPES.has(n.type)) count++;
    else if (n.type === 'binary_expression') {
      const op = n.childForFieldName('operator')?.type;
      if (op === 'and' || op === 'or') count++;
    }
    for (const c of n.namedChildren) {
      if (n.type === 'assignment_statement' && c.type === 'variable_list') continue;
      visit(c, counting);
    }
  };
  visit(body, true);
  return count;
}

// ---------------------------------------------------------------------------
// Function collection
// ---------------------------------------------------------------------------

function parametersOf(fn: TreeSitterNode): string[] {
  const params = fn.childForFieldName('parameters');
  if (!params) return [];
  return params.namedChildren.map((p) => (p.type === 'vararg_expression' ? '...' : p.text));
}

function entry(name: string, fn: TreeSitterNode, anchor: TreeSitterNode, isLocal: boolean): LuaFunctionEntry {
  const doc = luaDocumentation(anchor);
  return {
    name,
    ...splitReceiver(name),
    isAnonymous: false,
    isLocal,
    location: toSourceLocation(fn),
    parameters: parametersOf(fn),
    documentation: doc?.text ?? null,
    docTags: doc?.tags ?? [],
    complexity: luaComplexity(fn),
    body: fn.text,
    node: fn,
  };
}

/** `x, M.f = …, function() end` — pair each target with its value. */
function collectAssigned(
  targets: TreeSitterNode | null,
  values: TreeSitterNode | null,
  anchor: TreeSitterNode,
  isLocal: boolean,
  out: LuaFunctionEntry[],
): void {
  if (!targets || !values) return;
  const names = targets.namedChildren.filter((c) => c.type !== 'attribute');
  const exprs = values.namedChildren.filter((c) => c.type !== 'comment');
  names.forEach((target, i) => {
    const value = exprs[i];
    const name = luaVariablePath(target);
    if (!value || !name) return;
    if (value.type === 'function_definition') out.push(entry(name, value, anchor, isLocal));
    else if (value.type === 'table_constructor') collectTableFields(name, value, anchor, isLocal, out);
  });
}

/** `local T = { k = function() end }` → `T.k` (named fields only, one level). */
function collectTableFields(
  tableName: string,
  table: TreeSitterNode,
  anchor: TreeSitterNode,
  isLocal: boolean,
  out: LuaFunctionEntry[],
): void {
  for (const field of table.namedChildren) {
    if (field.type !== 'field') continue;
    const key = field.childForFieldName('name');
    const value = field.childForFieldName('value');
    if (key?.type !== 'identifier' || value?.type !== 'function_definition') continue;
    out.push(entry(`${tableName}.${key.text}`, value, luaDocumentation(field) ? field : anchor, isLocal));
  }
}

/** The `variable_list` / `expression_list` of an assignment statement. */
function assignmentParts(stmt: TreeSitterNode): { targets: TreeSitterNode | null; values: TreeSitterNode | null } {
  const targets = stmt.namedChildren.find((c) => c.type === 'variable_list') ?? null;
  const values = stmt.namedChildren.find((c) => c.type === 'expression_list') ?? null;
  return { targets, values };
}

/** The name an anonymous function is indexed and reported under. */
export const LUA_ANONYMOUS = '<anonymous>';

/** An anonymous function: no storage name, so no receiver, no doc, not exported. */
function anonymousEntry(fn: TreeSitterNode): LuaFunctionEntry {
  return {
    name: LUA_ANONYMOUS,
    isMethod: false,
    isAnonymous: true,
    isLocal: true,
    location: toSourceLocation(fn),
    parameters: parametersOf(fn),
    documentation: null,
    docTags: [],
    complexity: luaComplexity(fn),
    body: fn.text,
    node: fn,
  };
}

/**
 * Every named Lua function in a tree, in source order, at any nesting depth —
 * and, with `anonymous: true`, every anonymous one too (as `<anonymous>`), so
 * the result is every function the chunk defines.
 *
 * @param root - The tree's root (`chunk`) node.
 * @param options - `anonymous`: also return functions with no storage name.
 * @returns One entry per named function (per function, with `anonymous`).
 */
export function collectLuaFunctions(root: TreeSitterNode, options: { anonymous?: boolean } = {}): LuaFunctionEntry[] {
  const out: LuaFunctionEntry[] = [];
  const named = new Set<number>();
  const visit = (n: TreeSitterNode): void => {
    if (options.anonymous && n.type === 'function_definition' && !named.has(n.startIndex)) {
      out.push(anonymousEntry(n));
    }
    const before = out.length;
    if (n.type === 'function_declaration') {
      const name = luaVariablePath(n.childForFieldName('name'));
      if (name) out.push(entry(name, n, n, startsWithLocal(n)));
    } else if (n.type === 'variable_declaration') {
      // `local a, f = 1, function() end` — the assignment is a child node.
      const assign = n.namedChildren.find((c) => c.type === 'assignment_statement');
      if (assign) {
        const { targets, values } = assignmentParts(assign);
        collectAssigned(targets, values, n, true, out);
      }
    } else if (n.type === 'assignment_statement' && n.parent?.type !== 'variable_declaration') {
      const { targets, values } = assignmentParts(n);
      collectAssigned(targets, values, n, false, out);
    }
    // A function this statement named is not anonymous when the walk reaches it.
    for (let i = before; i < out.length; i++) named.add(out[i].node.startIndex);
    for (const c of n.namedChildren) visit(c);
  };
  visit(root);
  return out;
}
