/**
 * Lua language support — the adapter, the shared function reading, and every
 * seam a `.lua` path crosses (discovery, registry, phase format, index rows,
 * index-sync scanner).
 *
 * Fixtures: test-fixtures/lua/addon (modeled on BenAHammond/mobster@017f25b
 * Logic/Entries.lua + Store.lua) and test-fixtures/lua/broken.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { initializeLanguages, initParsers, LanguageRegistry } from '../index.js';
import { TreeSitterLuaAdapter, LuaSyntaxError } from './LuaAdapter.js';
import { collectLuaFunctions } from './luaSyntax.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { ALL_EXTENSIONS, getLanguageFromPath, getSourceExtensions } from '../../utils/fileDiscovery.js';
import { formatFor } from '../../phase/formats.js';
import { presentFormatsOf } from '../../phase/coverage.js';
import { luaFunctionIndexFacts } from '../../pipelineAdapters.js';
import { extractFunctionsFromSource } from '../../functionScanner.js';
import type { AST } from '../types.js';

const FIXTURES = path.resolve(__dirname, '../../../test-fixtures/lua');
const read = (rel: string): string => readFileSync(path.join(FIXTURES, rel), 'utf8');

const adapter = new TreeSitterLuaAdapter();
const parse = (file: string, src: string): Promise<AST> => adapter.parse(file, src);

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('Lua is audited — every seam a .lua path crosses', () => {
  it('discovery knows .lua, and the registry resolves it to the lua adapter', () => {
    expect(ALL_EXTENSIONS).toContain('.lua');
    expect(getSourceExtensions().has('.lua')).toBe(true);
    expect(LanguageRegistry.getInstance().getAdapterForFile('UI/MapPins.lua')?.name).toBe('lua');
    expect(getLanguageFromPath('Logic/Wire.lua')).toBe('lua');
  });

  it('a .lua path is the lua format — never defaulted to typescript', () => {
    expect(formatFor('Value.lua')).toBe('lua');
    // A pure-Lua tree must not mark TypeScript present (that would let every
    // TypeScript rule read "clean" over code it never read).
    expect(presentFormatsOf(['Core.lua', 'Logic/Wire.lua']).has('typescript')).toBe(false);
  });

  it('parses a WoW addon chunk (vararg header, shebang) with a real tree', async () => {
    const ast = await parse('Store.lua', read('addon/Store.lua'));
    expect(ast.language).toBe('lua');
    expect(ast.errors).toEqual([]);
    expect(ast.root.children!.length).toBeGreaterThan(0);
    ast.dispose?.();
    const other = await parse('Other.lua', read('broken/Other.lua'));
    expect(other.root.children![0].type).toBe('hash_bang_line');
    other.dispose?.();
  });
});

describe('Functions indexed — qualified dotted/colon names', () => {
  it('names every declaration form by where it is stored', async () => {
    const ast = await parse('Store.lua', read('addon/Store.lua'));
    const fns = collectLuaFunctions(getRawNode(ast.root));
    expect(fns.map((f) => f.name)).toEqual(['changed', 'Store.merge', 'Store:reset', 'Store.count', 'Format.line']);
    const by = new Map(fns.map((f) => [f.name, f]));
    expect(by.get('changed')).toMatchObject({ isLocal: true, isMethod: false });
    expect(by.get('Store.merge')).toMatchObject({ isLocal: false, isMethod: false, receiver: 'Store', parameters: ['e', 'fromSeed'] });
    expect(by.get('Store:reset')).toMatchObject({ isMethod: true, receiver: 'Store' });
    expect(by.get('Store.count')!.location.start.line).toBe(35);
    expect(by.get('Store.merge')!.location.start.line).toBe(24);
    ast.dispose?.();
  });

  it('reads the mobster Entries excerpt: local function + Entries.valid/merge', async () => {
    const ast = await parse('Entries.lua', read('addon/Logic/Entries.lua'));
    const names = adapter.extractFunctions(ast).map((f) => f.name);
    expect(names).toEqual(['Entries.new', 'validCounts', 'Entries.valid', 'Entries.merge']);
    ast.dispose?.();
  });

  it('`local f = function` and multi-target assignment', async () => {
    const src = 'local a, f = 1, function(x) return x end\nM.g, M["h"] = function() end, function() end\n';
    const ast = await parse('x.lua', src);
    const fns = collectLuaFunctions(getRawNode(ast.root));
    expect(fns.map((f) => [f.name, f.isLocal])).toEqual([['f', true], ['M.g', false], ['M.h', false]]);
    ast.dispose?.();
  });

  it('counts decision points, excluding nested function bodies', async () => {
    const src = [
      'function M.f(a, b)',
      '  if a and b then return 1 elseif a or b then return 2 end',
      '  for i = 1, 3 do end',
      '  while a do a = nil end',
      '  repeat b = nil until not b',
      '  local cb = function() if a then end end',
      'end',
    ].join('\n');
    const ast = await parse('c.lua', src);
    const f = collectLuaFunctions(getRawNode(ast.root)).find((x) => x.name === 'M.f')!;
    // 1 + if + and + elseif + or + for + while + repeat = 8; the nested `if` is cb's.
    expect(f.complexity).toBe(8);
    ast.dispose?.();
  });

  it('function-index rows carry the qualified name, language lua, and is_exported = !local', async () => {
    const src = read('addon/Store.lua');
    const ast = await parse('Store.lua', src);
    const facts = luaFunctionIndexFacts(ast, 'Store.lua', src);
    expect(facts[0].data).toEqual({ _action: 'clear-by-file', file_path: 'Store.lua' });
    const rows = facts.slice(1).map((f) => f.data as Record<string, unknown>);
    expect(rows.map((r) => r.name)).toEqual(['changed', 'Store.merge', 'Store:reset', 'Store.count', 'Format.line']);
    expect(new Set(rows.map((r) => r.language))).toEqual(new Set(['lua']));
    expect(rows.find((r) => r.name === 'changed')!.is_exported).toBe(0);
    expect(rows.find((r) => r.name === 'Store.merge')!.is_exported).toBe(1);
    ast.dispose?.();
  });

  it('the index-sync scanner reads the same functions as the audit visitor', () => {
    const fns = extractFunctionsFromSource(read('addon/Store.lua'), 'Store.lua');
    expect(fns.map((f) => f.name)).toEqual(['changed', 'Store.merge', 'Store:reset', 'Store.count', 'Format.line']);
    expect(new Set(fns.map((f) => f.language))).toEqual(new Set(['lua']));
  });
});

describe('Doc comments read — `---` blocks are documentation', () => {
  it('the `---` block above a function is its documentation, with @tags', async () => {
    const src = read('addon/Store.lua');
    const ast = await parse('Store.lua', src);
    const fns = new Map(collectLuaFunctions(getRawNode(ast.root)).map((f) => [f.name, f]));
    const merge = fns.get('Store.merge')!;
    expect(merge.documentation).toContain('Keeps the incoming entry when its version is higher than the held one.');
    expect(merge.documentation).toContain('Returns true when the held data changed.');
    expect(merge.docTags.map((t) => t.tag)).toEqual(['param', 'param', 'return']);
    expect(merge.docTags[0].text).toBe('e table the incoming entry');
    // The `-- Merge ----` banner above the doc block is not part of it.
    expect(merge.documentation).not.toContain('Merge ---');
    // The table-field form reads the `---` above its field.
    expect(fns.get('Format.line')!.documentation).toBe('One line per entry.');

    // Through the adapter interface too (FunctionInfo.jsDoc / getDocumentation).
    const info = adapter.extractFunctions(ast).find((f) => f.name === 'Store.merge')!;
    expect(info.jsDoc).toBe(merge.documentation);
    const node = adapter.findNodes(ast, { type: 'function_declaration', name: 'Store.merge' })[0];
    expect(adapter.getDocumentation(node)).toBe(merge.documentation);

    // The index row stores it as the function's documentation.
    const row = luaFunctionIndexFacts(ast, 'Store.lua', src)
      .map((f) => f.data as Record<string, unknown>)
      .find((r) => r.name === 'Store.merge')!;
    expect(row.has_jsdoc).toBe(1);
    expect(row.jsdoc_description).toBe(merge.documentation);
    expect(JSON.parse(row.jsdoc_tags as string)).toEqual({
      param: ['e table the incoming entry', 'fromSeed boolean? true when the entry comes from the shipped seed'],
      return: ['boolean changed'],
    });
    ast.dispose?.();
  });

  it('plain `--` comments, separated blocks and trailing comments are not documentation', async () => {
    const src = [
      '-- plain commentary',
      'function M.a() end',
      '--- detached by a blank line',
      '',
      'function M.b() end',
      'local x = 1 --- trailing on code',
      'function M.c() end',
    ].join('\n');
    const ast = await parse('d.lua', src);
    const docs = collectLuaFunctions(getRawNode(ast.root)).map((f) => f.documentation);
    expect(docs).toEqual([null, null, null]);
    ast.dispose?.();
  });
});

describe('Broken file isolated — a syntax error names its line', () => {
  it('parse() throws LuaSyntaxError at the error line; the sibling files parse', async () => {
    let err: unknown;
    try {
      await parse('Broken.lua', read('broken/Broken.lua'));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LuaSyntaxError);
    expect((err as LuaSyntaxError).line).toBe(10);
    expect((err as Error).message).toMatch(/^Lua syntax error at line 10:\d+/);

    for (const f of ['broken/Good.lua', 'broken/Other.lua']) {
      const ast = await parse(f, read(f));
      expect(adapter.extractFunctions(ast).length).toBe(1);
      ast.dispose?.();
    }
  });

  it('a missing `end` is an error too, not a silently truncated tree', async () => {
    await expect(parse('m.lua', 'function M.f()\n  return 1\n')).rejects.toThrow(LuaSyntaxError);
  });

  it('an unparseable statement names its own line', async () => {
    await expect(parse('e.lua', 'local a = 1\nlocal b = = 2\nlocal c = 3\n')).rejects.toThrow(/^Lua syntax error at line 2:/);
  });

  it('the index-sync scanner indexes nothing from a file that does not compile', () => {
    expect(extractFunctionsFromSource(read('broken/Broken.lua'), 'Broken.lua')).toEqual([]);
  });
});
