/**
 * Temporary code an edit leaves behind: a work marker, a `debugger`, a debug
 * print. Each is read as the authority that defines it reads it:
 *
 * - ESLint `no-warning-comments` (terms at the `start` of a comment,
 *   case-insensitive) and golangci `godox`: a comment that opens with TODO,
 *   FIXME, XXX or HACK, or with an upper-case BUG.
 * - ESLint `no-debugger`: a `debugger` statement.
 * - ESLint `no-console` with `allow: ["warn", "error"]`, and golangci
 *   `forbidigo`'s default `^(fmt\.Print(|f|ln)|print|println)$`: a print to
 *   stdout. A program whose stdout is its output prints on purpose, so a file
 *   that opens with a `#!` line and a Go `package main` are not read for prints.
 */
import type { ASTNode, LanguageAdapter } from '../types.js';
import { GO_LEFTOVER_SYNTAX } from '../go/leftoverSyntax.js';
import { TS_LEFTOVER_SYNTAX } from '../typescript/leftoverSyntax.js';

/** What kind of leftover a construct is. */
export type LeftoverKind = 'work-marker' | 'debugger' | 'debug-print';

/** One leftover in a file. */
export interface Leftover {
  line: number;
  column: number;
  kind: LeftoverKind;
  /** The construct as written, e.g. `TODO`, `debugger`, `console.log`. */
  construct: string;
}

const MARKER = /^(?:\/\/+|\/\*+|#)\s*\**\s*(?:(TODO|FIXME|XXX|HACK)\b|(BUG)\b)/i;

/** What the leftover walk asks of a language. */
export interface LeftoverSyntax {
  /** Whether the file's stdout is its output (a program entry point), so prints are deliberate. */
  printsAreOutput(source: string): boolean;
  /** Whether a call's callee, whitespace removed, prints to stdout. */
  isDebugPrint(callee: string): boolean;
  /** Whether a node is a debugger breakpoint statement; absent when the language has none. */
  isDebuggerStatement?(node: ASTNode): boolean;
}

/** Each language's answers; a language with none of its own is read as TypeScript. */
const SYNTAX: Readonly<Record<string, LeftoverSyntax>> = { go: GO_LEFTOVER_SYNTAX };

/**
 * The marker a comment opens with, if any.
 * @param comment - The comment's text, delimiters included.
 * @returns The marker as written, upper-cased; null when the comment opens with none.
 */
export function openingMarker(comment: string): string | null {
  const m = MARKER.exec(comment);
  if (!m) return null;
  if (m[1]) return m[1].toUpperCase();
  // godox's BUG is a keyword only upper-case; "bug" opens ordinary prose.
  return m[2] === 'BUG' ? 'BUG' : null;
}

/**
 * Every leftover in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param adapter - The file's language adapter.
 * @returns The leftovers, in source order.
 */
export function findLeftovers(root: ASTNode, source: string, adapter: LanguageAdapter): Leftover[] {
  const out: Leftover[] = [];
  const text = (n: ASTNode): string => source.slice(n.range[0], n.range[1]);
  const at = (n: ASTNode, kind: LeftoverKind, construct: string): void => {
    out.push({ line: n.location.start.line, column: n.location.start.column + 1, kind, construct });
  };
  const syntax = SYNTAX[adapter.name] ?? TS_LEFTOVER_SYNTAX;
  const printsAreOutput = source.startsWith('#!') || syntax.printsAreOutput(source);

  const visit = (node: ASTNode): void => {
    const call = printsAreOutput ? null : adapter.callTarget(node);
    if (adapter.isComment(node)) {
      const marker = openingMarker(text(node));
      if (marker) at(node, 'work-marker', marker);
    } else if (syntax.isDebuggerStatement?.(node)) {
      at(node, 'debugger', 'debugger');
    } else if (call) {
      const callee = text(call.callee ?? node).replace(/\s+/g, '');
      if (syntax.isDebugPrint(callee)) at(node, 'debug-print', callee);
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  return out.sort((a, b) => a.line - b.line || a.column - b.column);
}
