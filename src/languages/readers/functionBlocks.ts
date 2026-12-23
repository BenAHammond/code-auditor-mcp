/**
 * The largest top-level blocks of a function body: where a long function
 * could be split. Each language lists a function's top-level statements and
 * says what kind each one is (its adapter's `functionBlocks`, through
 * `tree-sitter/blockStatements.ts`); this module ranks them and names them,
 * the same way for every language.
 */
import type { FunctionBlock } from '../../facts/symbols.js';

/** What a top-level statement is, in the terms a block label uses. */
export type BlockKind = 'if' | 'switch' | 'loop' | 'try' | 'return' | 'declaration' | 'call' | 'defer' | 'go';

/** One top-level statement of a function body, as a language reads it. */
export interface BlockStatement {
  /** The statement's kind; null when no kind fits (the label then names its node type). */
  readonly kind: BlockKind | null;
  /** The grammar's name for the statement, used only when `kind` is null. */
  readonly typeName: string;
  /** The statement's source text. */
  readonly text: string;
  /** A `return` (or expression body) whose value is markup: JSX. */
  readonly returnsMarkup?: boolean;
  readonly line: number;
  readonly endLine: number;
}

/** The first line of a statement's text, cut at `(` or `=` and shortened. */
function head(text: string, cut: RegExp): string {
  const first = text.split('\n')[0];
  const at = first.search(cut);
  const shown = (at > 0 ? first.slice(0, at) : first).trim();
  return shown.length > 40 ? `${shown.slice(0, 37)}…` : shown;
}

/** What a reader calls the block: `a \`switch\``, `\`useEffect(…)\``, `the returned JSX`. */
function labelOf(s: BlockStatement): string {
  switch (s.kind) {
    case 'if': return 'an `if`';
    case 'switch': return 'a `switch`';
    case 'loop': return 'a loop';
    case 'try': return 'a `try`';
    case 'return': return s.returnsMarkup ? 'the returned JSX' : 'the `return`';
    case 'declaration': return `\`${head(s.text, /=|:=/)} = …\``;
    case 'call': return `\`${head(s.text, /\(/)}(…)\``;
    case 'defer': return 'a `defer`';
    case 'go': return 'a `go`';
    default: return s.typeName.replace(/_/g, ' ');
  }
}

/**
 * A function's three largest top-level blocks that each span at least a tenth
 * of it and 15 lines, largest first.
 *
 * @param line - The function's first line.
 * @param endLine - The function's last line.
 * @param statements - The function body's top-level statements.
 * @returns The blocks, or an empty list when no block dominates.
 */
export function rankBlocks(line: number, endLine: number, statements: readonly BlockStatement[]): FunctionBlock[] {
  const total = endLine - line + 1;
  return statements
    .map((s) => ({ s, span: s.endLine - s.line + 1 }))
    .filter(({ span }) => span >= 15 && span * 10 >= total)
    .sort((a, b) => b.span - a.span)
    .slice(0, 3)
    .map(({ s }) => ({ label: labelOf(s), line: s.line, endLine: s.endLine }));
}
