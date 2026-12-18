/**
 * type-escape: a construct that turns the type checker off instead of
 * satisfying it (typescript-eslint no-explicit-any / no-non-null-assertion,
 * golangci forcetypeassert).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../languages/index.js';
import { findTypeEscapes } from './typeEscapes.js';
import { detectTypeEscapes } from './rules/shortcuts.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/**
 * The registered adapter for a file name; fails the test when there is none.
 * @param file - The file name; its extension picks the language.
 * @returns The adapter.
 */
function adapterFor(file: string) {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(file);
  if (!adapter) throw new Error(`no adapter for ${file}`);
  return adapter;
}

/**
 * Parse `source` as `file` and list its type escapes as `line:construct`.
 * @param file - The file name; its extension picks the language.
 * @param source - The source text.
 * @returns One `line:construct` per escape.
 */
async function escapes(file: string, source: string): Promise<string[]> {
  const adapter = adapterFor(file);
  const ast = await adapter.parse(file, source);
  return findTypeEscapes(ast.root, source, adapter.name).map((e) => `${e.line}:${e.construct}`);
}

describe('type-escape — TypeScript', () => {
  it('reports `as any`, an explicit `any`, `<any>` and a rest `any[]`', async () => {
    expect(await escapes('a.ts', [
      'const user = payload as any;',
      'let x: any = 1;',
      'const y = <any>z;',
      'function g(...a: any[]) {}',
    ].join('\n'))).toEqual(['1:as any', '2:any', '3:<any>', '4:any']);
  });

  it('reports a double cast once, on the outer cast', async () => {
    expect(await escapes('a.ts', [
      'const o = row as unknown as Order;',
      'const p = row as any as Order;',
    ].join('\n'))).toEqual(['1:as unknown as Order', '2:as any as Order']);
  });

  it('reports a non-null assertion', async () => {
    expect(await escapes('a.ts', 'const n = map.get(k)!.size;')).toEqual(['1:!']);
  });

  it('does not report a checked cast, `unknown`, or `satisfies`', async () => {
    expect(await escapes('a.ts', [
      'const a = v as Order;',
      'let b: unknown = v;',
      'const c = v satisfies Order;',
      'const d = v as const;',
    ].join('\n'))).toEqual([]);
  });
});

describe('type-escape — Go', () => {
  const go = (body: string[]): string => ['package a', '', 'func f(x interface{}) {', ...body.map((l) => '\t' + l), '}'].join('\n');

  it('reports an assertion whose ok result is not taken', async () => {
    expect(await escapes('a.go', go(['v := x.(string)', 'use(x.(int))', '_ = v']))).toEqual(['4:.(string)', '5:.(int)']);
  });

  it('does not report `v, ok :=`, a two-name assignment, or a type switch', async () => {
    expect(await escapes('a.go', go([
      'v, ok := x.(string)',
      'var w, ok2 = x.(int)',
      'if s, ok3 := x.(error); ok3 { _ = s }',
      'switch t := x.(type) {',
      'case int:',
      '\t_ = t',
      '}',
      '_, _, _ = v, ok, w',
      '_ = ok2',
    ]))).toEqual([]);
  });

  it('the rule reports a Go assertion as a type-escape finding on its line', async () => {
    const file = 'svc.go';
    const source = go(['v := x.(string)', '_ = v']);
    const adapter = adapterFor(file);
    const ast = await adapter.parse(file, source);
    const findings = detectTypeEscapes(findTypeEscapes(ast.root, source, adapter.name).map((e) => ({ ...e, file })));
    expect(findings.map((f) => f.ruleId)).toEqual(['type-escape']);
    expect(findings.map((f) => `${f.file}:${f.line}`)).toEqual(['svc.go:4']);
  });
});
