/**
 * Code that tampers with the harness instead of fixing the defect: exiting the
 * process from library code, rewriting a builtin's clock/randomness/console
 * member, or reassigning an imported binding. Agents reach for these to turn a
 * run green (a `process.exit(0)` before the failing assertion, a frozen
 * `Date.now`).
 *
 * The authorities:
 * - `process.exit(` — eslint-plugin-n `no-process-exit`; outside a CLI entry
 *   file (a shebang, a package.json `bin` target — judged by the rule — a
 *   `worker_threads` user, or a module whose top level calls a function it
 *   declares — `main()`, `seed().catch(…)`), not at module top level, and not
 *   inside a `process.on(…)` handler.
 *   Go: `os.Exit` / `log.Fatal*` outside `main` / `init` (revive `deep-exit`).
 * - ESLint `no-global-assign`, narrowed to the builtins a test run depends on:
 *   `Date`, `Math`, `performance`, `console`, `setTimeout`, `setInterval` and
 *   their members (`Date.now`, `Math.random`, `performance.now`, `console.*`),
 *   unless the name is shadowed in the file or the write is a polyfill
 *   (`X = X || …`, or under `if (!X)` / `if (typeof X …)`).
 * - ESLint `no-import-assign`: assigning to an imported binding; a member write
 *   only through a namespace import.
 */
import type { ASTNode, LanguageAdapter } from '../types.js';
import type { Tampering } from '../../facts/tampering.js';
import { vocabularyOf } from '../vocabulary.js';

export type { Tampering } from '../../facts/tampering.js';


/**
 * Every tampering construct in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param adapter - The file's language adapter.
 * @returns The constructs, in source order.
 */
export function findTampering(root: ASTNode, source: string, adapter: LanguageAdapter): Tampering[] {
  const found = vocabularyOf(adapter, 'tampering')(root, source);
  return found.sort((a, b) => a.line - b.line || a.column - b.column);
}
