/**
 * The error-handling shape of a function body: what its try/catch or Go
 * `if err != nil` blocks do with the error. Read once per function by the
 * function-index reader (FunctionIndexFact.errorHandlingShape) and by
 * convention mining.
 */
import type { LanguageAdapter } from '../types.js';

/**
 * The error-handling shape of a function body, read by its language's
 * vocabulary (`errorHandlingShape`): the language parses the body and names the
 * shape. A language without that entry has no shape to name.
 *
 * @param body - The function's body text, as the index stores it.
 * @param adapter - The language adapter of the function's file; absent when unknown.
 * @returns The shape, or null when there is no body, no reader, or no error handling.
 */
export function detectErrorHandlingShape(body: string | undefined | null, adapter?: LanguageAdapter | null): string | null {
  if (!body) return null;
  return adapter?.vocabulary?.errorHandlingShape?.(body) ?? null;
}
