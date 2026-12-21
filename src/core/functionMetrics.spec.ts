/**
 * The function-metric core over plain facts: no parser, no language.
 */
import { describe, it, expect } from 'vitest';
import { collectFunctionLikes, oversizedFunctionLikes, methodsDeclaredApart, isErrorSubclass } from './functionMetrics.js';
import type { FileSymbols } from '../facts/symbols.js';

const fn = (name: string, extra: Record<string, unknown> = {}): FileSymbols => ({
  kind: 'function', file: 'a.ts', name, line: 1, endLine: 3, parameterCount: 0, parameterNames: [],
  lineCount: 3, complexity: 1, concernGroups: [], jsDoc: null, isAnonymousOrCallback: false, ...extra,
}) as FileSymbols;

const cls = (methods: { name: string; lineCount: number }[]): FileSymbols => ({
  kind: 'class', file: 'b.ts', name: 'Box', line: 1, column: 0, isExported: true, extends: null, implements: [],
  methodCount: methods.length, aggregateComplexity: 0, instanceofTargets: [], jsDoc: null,
  methods: methods.map((m) => ({ name: m.name, line: 2, parameterCount: 0, parameterNames: [], lineCount: m.lineCount, complexity: 1, throws: false, concernGroups: [], jsDoc: null, isNonPublic: false })),
}) as FileSymbols;

describe('function metrics core', () => {
  it('collects functions and class methods as function-likes', () => {
    expect(collectFunctionLikes([fn('a'), cls([{ name: 'm', lineCount: 4 }])]).map((f) => f.name)).toEqual(['a', 'm']);
  });

  it('keeps only function-likes over the limit', () => {
    const symbols = [fn('short', { lineCount: 10 }), fn('long', { lineCount: 60 }), cls([{ name: 'big', lineCount: 80 }])];
    expect(oversizedFunctionLikes(symbols, 50, (f) => f.lineCount).map((f) => f.name)).toEqual(['long', 'big']);
  });

  it('indexes methods declared apart from their type by scope and owner', () => {
    const m = fn('Close', { className: 'Conn', owner: { name: 'Conn', exported: true, scope: 'pkg/db' }, complexity: 2 });
    const free = fn('helper');
    const byOwner = methodsDeclaredApart([m, free]);
    expect([...byOwner.keys()]).toEqual(['pkg/db\0Conn']);
    expect(byOwner.get('pkg/db\0Conn')?.map((x) => x.name)).toEqual(['Close']);
  });

  it('resolves an error type up its extends chain, and only with a unique declaration', () => {
    const builtins = new Set(['Error']);
    const classes = [{ name: 'AppError', extends: 'Error' }, { name: 'NotFound', extends: 'AppError' }, { name: 'ShapeError', extends: null }];
    expect(isErrorSubclass('NotFound', classes, builtins)).toBe(true);
    expect(isErrorSubclass('ShapeError', classes, builtins)).toBe(false);
    expect(isErrorSubclass('Dup', [{ name: 'Dup', extends: 'Error' }, { name: 'dup', extends: null }], builtins)).toBe(false);
    expect(isErrorSubclass('Loop', [{ name: 'Loop', extends: 'Loop' }], builtins)).toBe(false);
  });
});
