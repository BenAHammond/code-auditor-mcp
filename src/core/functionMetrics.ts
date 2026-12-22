/**
 * Function and type metrics judged over plain symbol facts: the function-likes
 * the size rules measure, the methods a type has wherever they are declared,
 * and whether a type name resolves up its `extends` chain to an error type.
 *
 * Pure functions over `src/facts/` data; no language names, no syntax (see
 * specs/layered-facts.md). Language-specific data (a language's built-in error
 * types) is passed in by the rule from the language's idioms.
 */

import type { FileSymbols, FileFunctionSymbol, FunctionBlock } from '../facts/symbols.js';

/** Every function-like item the size rules iterate: standalone functions and
 *  class methods (whose size findings use the bare method name). */
export type FunctionLike = {
  name: string;
  file: string;
  line: number;
  column?: number;
  parameterCount: number;
  parameterNames: string[];
  /** Parameters left out of the count as ambient scope (Go's `ctx`). */
  ambientParameterNames?: string[];
  lineCount: number;
  complexity: number;
  concernGroups: string[];
  /** The body's largest top-level blocks, when the reader recorded them. */
  largestBlocks?: FunctionBlock[];
};

/**
 * The run's function-likes: each function symbol, and each class method.
 *
 * @param symbols - The run's file symbols.
 * @returns One function-like per function and method.
 */
export function collectFunctionLikes(symbols: readonly FileSymbols[]): FunctionLike[] {
  const out: FunctionLike[] = [];
  for (const s of symbols) {
    if (s.kind === 'function') {
      out.push(s);
    } else if (s.kind === 'class') {
      for (const m of s.methods) {
        out.push({ name: m.name, file: s.file, line: m.line, column: m.column, parameterCount: m.parameterCount, parameterNames: m.parameterNames, ambientParameterNames: m.ambientParameterNames, lineCount: m.lineCount, complexity: m.complexity, concernGroups: m.concernGroups, largestBlocks: m.largestBlocks });
      }
    }
  }
  return out;
}

/**
 * The function-likes whose measure exceeds `max`.
 *
 * @param symbols - The run's file symbols.
 * @param max - The largest allowed measure.
 * @param measure - The metric compared (`lineCount`, `parameterCount`).
 * @returns The oversized function-likes, in symbol order.
 */
export function oversizedFunctionLikes(
  symbols: readonly FileSymbols[],
  max: number,
  measure: (fn: FunctionLike) => number,
): FunctionLike[] {
  return collectFunctionLikes(symbols).filter((fn) => measure(fn) > max);
}

/** A method as class-size weighs it, wherever it is declared. */
export type SizedMethod = { name: string; line: number; complexity: number; file: string };

/**
 * Methods declared apart from their type (a method in a sibling file of its
 * type's scope) ride on no class symbol: each stays a function symbol whose
 * `owner` carries the type's name and the scope it attaches in. Index them by
 * scope and owner, so a type's whole method set can be counted.
 *
 * @param symbols - The run's file symbols.
 * @returns Methods per `scope\0owner` key.
 */
export function methodsDeclaredApart(symbols: readonly FileSymbols[]): Map<string, SizedMethod[]> {
  const byOwner = new Map<string, SizedMethod[]>();
  for (const s of symbols) {
    if (s.kind !== 'function') continue;
    const f = s as FileFunctionSymbol;
    if (!f.className || f.owner?.scope === undefined) continue;
    const key = `${f.owner.scope}\0${f.owner.name}`;
    const list = byOwner.get(key) ?? [];
    list.push({ name: f.name, line: f.line, complexity: f.complexity, file: f.file });
    byOwner.set(key, list);
  }
  return byOwner;
}

/** A class declaration as the `extends` walk sees it. */
export type ExtendingClass = { readonly name: string; readonly extends: string | null };

/**
 * True when `name` resolves, up its `extends` chain against the run's class
 * declarations, to one of the language's built-in error types. Resolution is
 * unique-global (case-insensitive): a name matching zero or several classes
 * does not resolve, so a missing or ambiguous declaration is "not an error" (a
 * missing edge is safer than a fabricated one). Not a `/Error$/` name test: a
 * domain class whose name merely ends in "Error" does not pass.
 *
 * @param name - The type name to resolve.
 * @param classes - The run's class declarations.
 * @param builtinErrors - The language's built-in error type names.
 * @returns Whether the chain reaches a built-in error type.
 */
export function isErrorSubclass(name: string, classes: ReadonlyArray<ExtendingClass>, builtinErrors: ReadonlySet<string>): boolean {
  const seen = new Set<string>();
  let current = name;
  while (current) {
    if (builtinErrors.has(current)) return true;
    const key = current.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    const matches = classes.filter((c) => c.name.toLowerCase() === key);
    if (matches.length !== 1) return false;
    current = matches[0].extends ?? '';
  }
  return false;
}
