/**
 * TypeScript / JavaScript answers to the leftover walk: ESLint `no-console`
 * with `allow: ["warn", "error"]` — `console.log` and its stdout siblings
 * print; `console.warn` / `console.error` are diagnostics.
 */
import type { LeftoverSyntax } from '../readers/leftovers.js';

const CONSOLE_PRINTS = new Set(['log', 'info', 'debug', 'trace', 'dir', 'dirxml', 'table']);

/** TypeScript / JavaScript leftover syntax, and findLeftovers' default for a language without its own. */
export const TS_LEFTOVER_SYNTAX: LeftoverSyntax = {
  printsAreOutput: () => false,
  isDebuggerStatement: (node) => node.type === 'debugger_statement',
  isDebugPrint(callee) {
    const [object, method, ...rest] = callee.split('.');
    return object === 'console' && rest.length === 0 && CONSOLE_PRINTS.has(method);
  },
};
