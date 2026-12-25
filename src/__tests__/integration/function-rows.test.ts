/**
 * The `functions` index rows — the one producer behind the audit's index write,
 * `index.sync` and `changed` — read from source in each indexed language.
 *
 * Covers what the index stores beyond the phase facts: unused imports (a name
 * used only in a type position, or re-exported, is used), module dependencies,
 * per-language rows (TypeScript class methods, a `forwardRef` component's
 * calls, Go functions and methods, Lua qualified names and docs), and the
 * callee names every language records the same way.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../../languages/index.js';
import { functionRowsForSource, type FunctionRow } from '../../codeIndex/functionRows.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const unusedOf = (rows: FunctionRow[]) => [...new Set(rows.flatMap((r) => (r.metadata?.unusedImports as string[] | undefined) ?? []))].sort();
const named = (rows: FunctionRow[], name: string) => rows.find((r) => r.name === name);

describe('unused imports', () => {
  it('a name used only in a type position is used: an `extends` base, `typeof`, an annotation', async () => {
    const rows = await functionRowsForSource(
      [
        "import { ns } from './x';",
        "import { A, Shape } from './y';",
        'interface X extends ns.Base {}',
        'type T = typeof A;',
        'export function area(s: Shape): number { return 1; }',
      ].join('\n'),
      '/p/types.ts',
    );
    expect(unusedOf(rows)).toEqual([]);
  });

  it('a value import referenced nowhere is unused; a re-exported one is used', async () => {
    const rows = await functionRowsForSource(
      [
        "import { used, unused, forwarded } from './lib';",
        'export { forwarded };',
        'export function run() { return used(); }',
      ].join('\n'),
      '/p/run.ts',
    );
    expect(unusedOf(rows)).toEqual(['unused']);
  });

  it('a type-only import is left out unless type-only imports are configured', async () => {
    const source = ["import type { Never } from './t';", 'export function f() { return 1; }'].join('\n');
    expect(unusedOf(await functionRowsForSource(source, '/p/t.ts'))).toEqual([]);
    expect(unusedOf(await functionRowsForSource(source, '/p/t.ts', { unusedImportsConfig: { includeTypeOnlyImports: true } }))).toEqual(['Never']);
  });

  it('a Go file has no unused imports: every import binds its package name', async () => {
    const rows = await functionRowsForSource(
      ['package store', '', 'import (', '\t"fmt"', '\tv2 "example.com/lib/v2"', '\t"example.com/mod/v3"', ')', '', 'func Describe() string { return fmt.Sprint(v2.Name, mod.Version) }'].join('\n'),
      '/p/store.go',
    );
    expect(rows.map((r) => r.name)).toEqual(['Describe']);
    expect(unusedOf(rows)).toEqual([]);
    expect(rows[0].metadata?.usedImports).toEqual(['fmt', 'v2', 'mod']);
  });
});

describe('rows per language', () => {
  it('TypeScript class methods are rows, with their calls', async () => {
    const rows = await functionRowsForSource(
      ['export class Repo {', '  find(id: string) { return this.load(id); }', '  load(id: string) { return fetchRow(id); }', '}', 'function fetchRow(id: string) { return id; }'].join('\n'),
      '/p/repo.ts',
    );
    expect(named(rows, 'find')?.metadata?.entityType).toBe('method');
    expect(named(rows, 'load')?.metadata?.functionCalls).toEqual(['fetchRow']);
  });

  it('a forwardRef component carries its calls and its child elements', async () => {
    const rows = await functionRowsForSource(
      [
        "import { forwardRef } from 'react';",
        "import { useFormContext } from 'react-hook-form';",
        'export const Field = forwardRef<HTMLInputElement, { name: string }>(({ name }, ref) => {',
        '  const { register } = useFormContext();',
        '  return <label><input {...register(name)} ref={ref} /></label>;',
        '});',
      ].join('\n'),
      '/p/Field.tsx',
    );
    const field = named(rows, 'Field');
    expect(field?.metadata?.entityType).toBe('component');
    expect(field?.metadata?.functionCalls).toEqual(expect.arrayContaining(['useFormContext', 'register']));
    expect(field?.jsxElements).toEqual(expect.arrayContaining(['label', 'input']));
    expect(field?.dependencies).toEqual(['react', 'react-hook-form']);
  });

  it('Go functions and methods are rows, a method named by its receiver', async () => {
    const rows = await functionRowsForSource(
      ['package store', '', 'type Store struct{}', '', 'func (s *Store) Save(id string) error { return persist(id) }', '', 'func persist(id string) error { return nil }'].join('\n'),
      '/p/save.go',
    );
    expect(rows.map((r) => [r.name, r.metadata?.entityType])).toEqual([['Save', 'method'], ['persist', 'function']]);
    expect(named(rows, 'Save')?.metadata?.functionCalls).toEqual(['persist']);
  });

  it('Lua functions are rows under their qualified names, with their `---` docs', async () => {
    const rows = await functionRowsForSource(
      ['local Store = {}', '', '--- Merge two tables.', 'function Store.merge(a, b)', '  return a', 'end', '', 'local function helper() end', '', 'return Store'].join('\n'),
      '/p/store.lua',
    );
    expect(rows.map((r) => r.name)).toEqual(['Store.merge', 'helper']);
    expect(named(rows, 'Store.merge')?.jsDoc?.description).toBe('Merge two tables.');
    expect(named(rows, 'helper')?.metadata?.isExported).toBe(false);
  });
});

describe('callee names, the same in every language', () => {
  it('TypeScript: a generic call, a wrapped name, `this`, an imported base and an unnamed value', async () => {
    const rows = await functionRowsForSource(
      [
        "import { pool } from './db.js';",
        'export class Repo {',
        '  async load(db: unknown, rows: string[][]) {',
        '    await query<string>(1);',
        '    (db as Db).exec();',
        '    db!.close();',
        '    this.cache.clear();',
        '    pool.connect();',
        '    rows[0].map(String);',
        "    'a'.repeat(2);",
        '    make().run();',
        '  }',
        '}',
      ].join('\n'),
      '/p/repo.ts',
    );
    expect(named(rows, 'load')?.metadata?.functionCalls).toEqual([
      'query', 'db.exec', 'db.close', 'cache.clear', './db.js#pool.connect', '().map', '().repeat', '().run', 'make',
    ]);
  });

  it('Go: a package call, a call result and a composite literal base', async () => {
    const rows = await functionRowsForSource(
      [
        'package api',
        '',
        'func Write(w io.Writer, v any, n string) {',
        '\tjson.NewEncoder(w).Encode(v)',
        '\tpgx.Identifier{n}.Sanitize()',
        '\thandlers[0]()',
        '}',
      ].join('\n'),
      '/p/write.go',
    );
    expect(named(rows, 'Write')?.metadata?.functionCalls).toEqual(['().Encode', 'json.NewEncoder', '().Sanitize', '[dynamic]']);
  });
});
