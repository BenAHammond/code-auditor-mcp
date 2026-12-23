/**
 * The error-handling shape of a function body: what its try/catch or Go
 * `if err != nil` blocks do with the error. Read once per function by the
 * function-index reader (FunctionIndexFact.errorHandlingShape) and by
 * convention mining.
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';
import { getParser, isInitialized } from '../tree-sitter/parser.js';
import { goErrorHandlingShape } from '../go/errorHandlingShape.js';
import { tsErrorHandlingShape } from '../typescript/errorHandlingShape.js';

/**
 * Detect the error-handling shape used in a function body.
 *
 * Returns null when the body has no error handling (function excluded from the
 * corpus for mode computation), or when it exhibits *more than one* distinct
 * shape — a multi-shape body cleanly exemplifies no single convention and must
 * not bias the dominant-shape histogram either way.
 *
 * Detection is structural (tree-sitter AST), not a first-match regex over raw
 * text:
 *   - `try-catch`     — a `catch_clause` (a real try/catch, not `try`/`finally`)
 *   - `promise-catch` — a `.catch(...)` call
 *   - `if-err`        — an `if` whose condition is a bare error-presence check
 *                       (`if (err)`, `if (!err)`, `if (err != null)`), not type
 *                       narrowing (`err instanceof Error`) or member access
 *
 * A string/comment containing `try {` or `if (err)` no longer registers, and a
 * body that mixes two shapes is no longer collapsed to whichever the regex
 * happened to see first.
 * Go has no try/catch; its shapes are what an `if err != nil { … }` does with
 * the error (see go/errorHandlingShape.ts).
 * @param body The function body source (may be null/undefined).
 * @param language The body's language: `go`, or anything else for TypeScript/JavaScript.
 * @returns The detected error-handling shape, or null when none is present.
 */
export function detectErrorHandlingShape(body: string | undefined | null, language = 'typescript'): string | null {
  if (!body) return null;
  const ownReader = ERROR_SHAPE_READERS[language];
  if (ownReader) return ownReader(body);

  // AST-level detection requires the tree-sitter runtime. In a pure-DB context
  // where it is not yet initialised we cannot honestly classify the body, so
  // return null rather than fall back to a text proxy.
  return withParsedBody('typescript', `async function __ca() ${body}`, tsErrorHandlingShape);
}

/** Parse `source` with the grammar for `lang`, hand the root to `read`, and
 *  free the tree: web-tree-sitter trees live in the WASM heap, which garbage
 *  collection never reclaims, and this runs once per function body. Null when
 *  the runtime is not initialised or the parse fails. */
function withParsedBody<T>(lang: 'typescript' | 'go', source: string, read: (root: TreeSitterNode) => T | null): T | null {
  if (!isInitialized()) return null;
  let tree: ReturnType<ReturnType<typeof getParser>['parse']> | undefined;
  try {
    tree = getParser(lang).parse(source);
    return tree ? read(tree.rootNode) : null;
  } catch {
    return null;
  } finally {
    tree?.delete();
  }
}

/** Languages that read a body's error-handling shape their own way; any other is parsed as TypeScript. */
const ERROR_SHAPE_READERS: Readonly<Record<string, (body: string) => string | null>> = {
  go: (body) => withParsedBody('go', `package p\nfunc __ca() ${body}`, goErrorHandlingShape),
};
