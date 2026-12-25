/**
 * A tree-sitter parse turned into the language layer's AST, the same way for
 * every grammar: the parse errors are read off the parse, the parse is copied
 * once into the plain syntax tree, and the WASM tree is freed at once — no
 * reader ever walks the parser's own nodes.
 */

import type { Tree } from 'web-tree-sitter';
import type { AST } from '../types.js';
import { toASTNode } from './converter.js';
import { collectParseErrors } from './parseErrors.js';
import { plainTree } from './syntaxTree.js';
import { getParser } from './parser.js';

/**
 * The AST of a parse. Frees `tree`: the AST holds only the plain copy.
 *
 * @param tree - The parse; deleted before this returns.
 * @param content - The text that was parsed.
 * @param filePath - The parsed file.
 * @param language - The grammar's language id (`typescript`, `tsx`, `go`, `css`, …).
 * @returns The AST, with every parse error tree-sitter's recovery left.
 */
export function astFromParse(tree: Tree, content: string, filePath: string, language: string): AST {
  const errors = collectParseErrors(tree.rootNode);
  const syntax = plainTree(tree, content);
  tree.delete();
  return { root: toASTNode(syntax, undefined, language), language, filePath, errors, dispose: () => {} };
}

/**
 * Parse source synchronously with one tree-sitter grammar: the shared body of
 * every tree-sitter adapter's `parseSync`.
 *
 * @param grammar - The grammar key (`typescript`, `tsx`, `go`, `lua`, `css`, `scss`).
 * @param filePath - The file's path, recorded on the AST.
 * @param content - The source text.
 * @returns The AST (syntax errors recorded on it), or null when the parser yields no tree.
 */
export function parseSyncWithGrammar(grammar: string, filePath: string, content: string): AST | null {
  const tree = getParser(grammar, grammar === 'tsx').parse(content);
  return tree ? astFromParse(tree, content, filePath, grammar) : null;
}
