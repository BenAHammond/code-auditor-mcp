/**
 * Go's answers to the leftover walk: golangci `forbidigo`'s default
 * `^(fmt\.Print(|f|ln)|print|println)$` prints to stdout, and a
 * `package main` file's stdout is its output.
 */
import type { LeftoverSyntax } from '../readers/leftovers.js';

const PRINTS = new Set(['fmt.Print', 'fmt.Printf', 'fmt.Println', 'print', 'println']);

/** Go's leftover syntax: findLeftovers picks it for files whose language is go. */
export const GO_LEFTOVER_SYNTAX: LeftoverSyntax = {
  printsAreOutput: (source) => /^\s*package\s+main\b/m.test(source),
  isDebugPrint: (callee) => PRINTS.has(callee),
};
