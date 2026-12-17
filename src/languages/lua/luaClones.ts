/**
 * The Lua readings the duplication rules compare: every string literal, and
 * every clone candidate (a function's parameters + body, or a control-flow
 * statement) as its token sequence.
 *
 * Pure functions over a parsed Lua {@link AST}, returning plain data — the raw
 * tree-sitter nodes stay inside `src/languages/`. The phase producers
 * (`src/phase/luaDuplication.ts`) project these onto the `string-literals` and
 * `code-block` facts.
 *
 * Tokens are the tree's leaves with comments dropped, so two copies that differ
 * only in whitespace, line breaks or comments read the same, and a string
 * literal is one token (its quoted text) rather than its parts.
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';
import type { AST } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { collectLuaFunctions } from './luaSyntax.js';

/** One Lua string literal. */
export interface LuaStringLiteral {
  /** The literal's source text, delimiters included (`"a"`, `'a'`, `[[a]]`). */
  value: string;
  /** The text between the delimiters, as written (escapes not decoded). */
  content: string;
  /** 1-based line of the literal's start. */
  line: number;
  /** 1-based column of the literal's start. */
  column: number;
  /** The innermost enclosing function: its qualified name (`ns.util.isSecret`),
   *  `fn:<line>:<column>` for an anonymous one, or `top-level`. */
  enclosingFunction: string;
}

/** One clone candidate: a function or a control-flow statement. */
export interface LuaCloneBlock {
  /** The node type (`function_declaration`, `function_definition`,
   *  `for_statement`, …). */
  nodeType: string;
  /** The function's qualified name; null for an anonymous function or a
   *  control-flow statement. */
  name: string | null;
  start: { line: number; column: number };
  end: { line: number; column: number };
  /** The node's source text. */
  text: string;
  /** The comparison key: for a function, its parameter tokens then its body
   *  tokens (the name and `local` keyword are not part of it, so a copy stored
   *  under another name compares equal); for a statement, its own tokens. */
  key: string;
  /** The same tokens as `key`, with names read as `ID` and literals as `LIT`
   *  (space-separated): what the structural-similarity rule compares. */
  skeleton: string;
  /** Tokens in the compared body: the function body, or the whole statement. */
  bodyTokenCount: number;
}

/** Control-flow statements compared as blocks, matching the TS block set
 *  (if/for/while/do) plus Lua's `repeat … until`. */
const CLONE_STATEMENT_TYPES = new Set([
  'if_statement',
  'for_statement',
  'while_statement',
  'repeat_statement',
  'do_statement',
]);

/** True for a Lua function node (declared or assigned/anonymous). */
function isFunctionNode(n: TreeSitterNode): boolean {
  return n.type === 'function_declaration' || n.type === 'function_definition';
}

/** Append the leaf tokens of `node` to `out`, comments dropped, a string kept
 *  whole. */
function collectTokens(node: TreeSitterNode | null, out: string[]): string[] {
  if (!node || node.type === 'comment') return out;
  if (node.type === 'string' || node.childCount === 0) {
    out.push(node.text);
    return out;
  }
  for (const c of node.children) collectTokens(c, out);
  return out;
}

/** Leaf types read as a literal in a structural skeleton. */
const LITERAL_LEAVES = new Set(['string', 'number', 'true', 'false', 'nil']);

/**
 * A node's structural skeleton: its tokens with every name read as `ID` and
 * every literal as `LIT`, keywords and punctuation kept. Two copies that differ
 * only in names and literal values have the same skeleton.
 */
function collectShape(node: TreeSitterNode | null, out: string[]): string[] {
  if (!node || node.type === 'comment') return out;
  if (node.type === 'string' || node.childCount === 0) {
    out.push(node.type === 'identifier' ? 'ID' : LITERAL_LEAVES.has(node.type) ? 'LIT' : node.text);
    return out;
  }
  for (const c of node.children) collectShape(c, out);
  return out;
}

/** 1-based start/end of a node. */
function span(n: TreeSitterNode): Pick<LuaCloneBlock, 'start' | 'end'> {
  return {
    start: { line: n.startPosition.row + 1, column: n.startPosition.column + 1 },
    end: { line: n.endPosition.row + 1, column: n.endPosition.column + 1 },
  };
}

/** The qualified names of the named functions in a tree, keyed by node start. */
function functionNames(root: TreeSitterNode): Map<number, string> {
  const names = new Map<number, string>();
  for (const fn of collectLuaFunctions(root)) names.set(fn.node.startIndex, fn.name);
  return names;
}

/** The enclosing-function label of a node (innermost function wins). */
function enclosingLabel(node: TreeSitterNode, names: Map<number, string>): string {
  for (let p = node.parent; p; p = p.parent) {
    if (!isFunctionNode(p)) continue;
    return names.get(p.startIndex) ?? `fn:${p.startPosition.row + 1}:${p.startPosition.column + 1}`;
  }
  return 'top-level';
}

/**
 * Every string literal in a Lua tree, in source order.
 *
 * @param ast - The parsed Lua file.
 * @returns One entry per `string` node.
 */
export function luaStringLiterals(ast: AST): LuaStringLiteral[] {
  const root = getRawNode(ast.root);
  const names = functionNames(root);
  const out: LuaStringLiteral[] = [];
  for (const n of root.descendantsOfType('string')) {
    if (!n) continue;
    out.push({
      value: n.text,
      content: n.childForFieldName('content')?.text ?? '',
      line: n.startPosition.row + 1,
      column: n.startPosition.column + 1,
      enclosingFunction: enclosingLabel(n, names),
    });
  }
  return out;
}

/**
 * Every clone candidate in a Lua tree, in source order: each function (named
 * or anonymous) and each control-flow statement, at any depth.
 *
 * @param ast - The parsed Lua file.
 * @returns One entry per function / control-flow node.
 */
export function luaCloneBlocks(ast: AST): LuaCloneBlock[] {
  const root = getRawNode(ast.root);
  const names = functionNames(root);
  const out: LuaCloneBlock[] = [];
  const visit = (n: TreeSitterNode): void => {
    if (isFunctionNode(n)) {
      const body = collectTokens(n.childForFieldName('body'), []);
      const params = collectTokens(n.childForFieldName('parameters'), []);
      const shape = [
        ...collectShape(n.childForFieldName('parameters'), []),
        ...collectShape(n.childForFieldName('body'), []),
      ];
      out.push({
        nodeType: n.type,
        name: names.get(n.startIndex) ?? null,
        ...span(n),
        text: n.text,
        key: `${params.join(' ')}\n${body.join(' ')}`,
        skeleton: shape.join(' '),
        bodyTokenCount: body.length,
      });
    } else if (CLONE_STATEMENT_TYPES.has(n.type)) {
      const tokens = collectTokens(n, []);
      out.push({
        nodeType: n.type,
        name: null,
        ...span(n),
        text: n.text,
        key: tokens.join(' '),
        skeleton: collectShape(n, []).join(' '),
        bodyTokenCount: tokens.length,
      });
    }
    for (const c of n.namedChildren) if (c) visit(c);
  };
  visit(root);
  return out;
}

/** One Lua table constructor assigned to a single target, read as a shape. */
export interface LuaTableFragment {
  /** The assignment target's text (`opts`, `M.defaults`, `self.cfg`). */
  target: string;
  /** The keyed fields' names, in source order (`a = …` → `a`, `["b"] = …` →
   *  `b`); positional fields carry no name and are not listed. */
  names: string[];
  /** The constructor's source text. */
  text: string;
  start: { line: number; column: number };
  end: { line: number; column: number };
}

/** A keyed field's name, or null for a positional field. */
function fieldName(field: TreeSitterNode): string | null {
  const name = field.childForFieldName('name');
  if (!name) return null;
  if (name.type === 'identifier') return name.text;
  if (name.type === 'string') return name.childForFieldName('content')?.text ?? null;
  return null;
}

/**
 * Every table constructor that is the whole value of a single-target
 * assignment (`local opts = {…}`, `M.opts = {…}`): the Lua counterpart of an
 * object literal assigned to a declaration or assignment target. A
 * multi-target assignment (`a, b = {…}, {…}`) has no single target and is
 * skipped, as for Go.
 *
 * @param ast - The parsed Lua file.
 * @returns One entry per such constructor, in source order.
 */
export function luaTableFragments(ast: AST): LuaTableFragment[] {
  const out: LuaTableFragment[] = [];
  const visit = (n: TreeSitterNode): void => {
    if (n.type === 'assignment_statement') {
      const vars = n.namedChildren.find((c) => c?.type === 'variable_list');
      const values = n.namedChildren.find((c) => c?.type === 'expression_list');
      const target = vars?.namedChildren.length === 1 ? vars.namedChildren[0] : null;
      const value = values?.namedChildren.length === 1 ? values.namedChildren[0] : null;
      if (target && value?.type === 'table_constructor') {
        const names = value.namedChildren
          .filter((c): c is TreeSitterNode => c?.type === 'field')
          .map(fieldName)
          .filter((x): x is string => x !== null);
        out.push({ target: target.text, names, text: value.text, ...span(value) });
      }
    }
    for (const c of n.namedChildren) if (c) visit(c);
  };
  visit(getRawNode(ast.root));
  return out;
}
