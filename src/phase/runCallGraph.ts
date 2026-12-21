/**
 * The call graph of one audit run, built from its own `function-index` fact:
 * every function the run indexed, and an edge from a function to each project
 * function its calls name. A call is resolved by the name it ends in, in the
 * caller's file first, then its directory (a Go package, a TS folder), then
 * anywhere in the project when exactly one function has that name. A call that
 * matches several functions elsewhere, or none, adds no edge.
 */

import { supportFor } from './languageSupport.js';
import { dirname } from 'node:path';
import type { CallGraphFact } from './types.js';
import type { FunctionIndexFact } from '../facts/functionIndex.js';
import { isMethodOfCallResult } from '../utils/dependencyExtractor.js';

/** The name a call or a declaration ends in: `h.db.Exec` → `Exec`,
 *  `Store.Get` → `Get`. */
function lastName(qualified: string): string {
  return qualified.slice(qualified.lastIndexOf('.') + 1);
}

/** Whether a call can reach `callee`. Where the callee's language reaches
 *  methods only through `this` from their own class (TypeScript), a call names
 *  no type, so a method of any other class sharing the name is not what it
 *  calls; where methods are reached by name (Go), any is. */
function reachable(callee: FunctionIndexFact, caller: FunctionIndexFact): boolean {
  if (supportFor(callee.language).methodsReachableByName || !callee.receiver) return true;
  return caller.receiver?.type === callee.receiver.type && caller.file === callee.file;
}

/** The functions a call names, nearest first: same file, same directory, or the
 *  one function in the project with that name. */
function resolveCallee(
  call: string,
  caller: FunctionIndexFact,
  byName: ReadonlyMap<string, ReadonlyArray<{ id: number; fn: FunctionIndexFact }>>,
): number[] {
  const named = (byName.get(lastName(call)) ?? []).filter((c) => reachable(c.fn, caller));
  const sameFile = named.filter((c) => c.fn.file === caller.file);
  if (sameFile.length > 0) return sameFile.map((c) => c.id);
  const dir = dirname(caller.file);
  const sameDir = named.filter((c) => dirname(c.fn.file) === dir);
  if (sameDir.length > 0) return sameDir.map((c) => c.id);
  return named.length === 1 ? [named[0].id] : [];
}

/**
 * Build the run's call graph.
 *
 * @param functions The run's `function-index` fact.
 * @returns The functions (ids assigned in file, line order) and the call edges.
 */
export function buildRunCallGraph(functions: readonly FunctionIndexFact[]): CallGraphFact {
  const ordered = [...functions].sort((a, b) =>
    (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const byName = new Map<string, Array<{ id: number; fn: FunctionIndexFact }>>();
  ordered.forEach((fn, i) => {
    const key = lastName(fn.name);
    const list = byName.get(key);
    if (list) list.push({ id: i + 1, fn });
    else byName.set(key, [{ id: i + 1, fn }]);
  });

  const edges = new Set<string>();
  const callEdges: Array<{ fromId: number; toId: number }> = [];
  ordered.forEach((caller, i) => {
    const fromId = i + 1;
    for (const call of new Set(caller.functionCalls)) {
      // A method of a call's result names no declaration we can see.
      if (isMethodOfCallResult(call)) continue;
      for (const toId of resolveCallee(call, caller, byName)) {
        const key = `${fromId}>${toId}`;
        if (toId === fromId || edges.has(key)) continue;
        edges.add(key);
        callEdges.push({ fromId, toId });
      }
    }
  });

  return {
    functions: ordered.map((f, i) => ({
      id: i + 1,
      name: f.name,
      filePath: f.file,
      lineNumber: f.line,
      usedImports: f.usedImports,
      isExported: f.isExported,
    })),
    callEdges,
  };
}
