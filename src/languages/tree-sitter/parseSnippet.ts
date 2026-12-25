/**
 * Parse a short source snippet with one grammar and read its tree, freeing the
 * tree afterwards. For readers that classify a stored text (a function body
 * from the index) outside a file walk.
 */
import { plainTree, type SyntaxNode } from './syntaxTree.js';
import { getParser, isInitialized } from './parser.js';

/**
 * Parse `source` with the `grammar` parser and read its root.
 *
 * @param grammar - The grammar to parse with (a parser.ts language id).
 * @param source - The snippet's text.
 * @param read - Reads the parsed root.
 * @returns What `read` returns; null when the runtime is not initialised (a
 *   pure-DB context cannot classify the text honestly) or the parse fails.
 */
export function withParsedSnippet<T>(grammar: string, source: string, read: (root: SyntaxNode) => T | null): T | null {
  if (!isInitialized()) return null;
  let tree: ReturnType<ReturnType<typeof getParser>['parse']> | undefined;
  try {
    tree = getParser(grammar).parse(source);
    return tree ? read(plainTree(tree, source)) : null;
  } catch {
    return null;
  } finally {
    tree?.delete();
  }
}
