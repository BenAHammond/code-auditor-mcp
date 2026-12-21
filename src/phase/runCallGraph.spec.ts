/**
 * The run's call graph resolves a call by the name it ends in: same file, then
 * same directory, then the one function in the project with that name.
 */
import { describe, it, expect } from 'vitest';
import { buildRunCallGraph } from './runCallGraph.js';
import type { FunctionIndexFact } from '../facts/functionIndex.js';

/** A function-index entry with only what the graph reads. */
function fn(file: string, name: string, line: number, functionCalls: string[] = []): FunctionIndexFact {
  return {
    file, name, line, endLine: line + 1, entityType: 'function', componentType: null,
    isExported: true, complexity: 1, body: null, functionCalls, usedImports: [], language: 'go',
  };
}

/** Edges as `caller -> callee (file)`. */
function edges(fns: FunctionIndexFact[]): string[] {
  const g = buildRunCallGraph(fns);
  const byId = new Map(g.functions.map((f) => [f.id, f]));
  return g.callEdges.map((e) => `${byId.get(e.fromId)!.name} -> ${byId.get(e.toId)!.name} (${byId.get(e.toId)!.filePath})`).sort();
}

describe('buildRunCallGraph', () => {
  it('prefers the caller file, then its directory, then a unique name elsewhere', () => {
    expect(edges([
      fn('/p/a/x.go', 'Run', 1, ['Check', 'Save', 'Audit']),
      fn('/p/a/x.go', 'Check', 10),
      fn('/p/a/y.go', 'Check', 1),
      fn('/p/a/y.go', 'Save', 5),
      fn('/p/b/z.go', 'Save', 1),
      fn('/p/c/w.go', 'Audit', 1),
    ])).toEqual([
      'Run -> Audit (/p/c/w.go)',
      'Run -> Check (/p/a/x.go)',
      'Run -> Save (/p/a/y.go)',
    ]);
  });

  it('resolves a qualified call by its last name, and skips an ambiguous one', () => {
    expect(edges([
      fn('/p/a/x.go', 'Run', 1, ['validate.Check', 'store.Put']),
      fn('/p/v/v.go', 'Check', 1),
      fn('/p/s1/s.go', 'Put', 1),
      fn('/p/s2/s.go', 'Put', 1),
    ])).toEqual(['Run -> Check (/p/v/v.go)']);
  });

  it('adds no edge for a method of a call result or for recursion', () => {
    expect(edges([
      fn('/p/a/x.go', 'run', 1, ['().run', 'run']),
    ])).toEqual([]);
  });
});
