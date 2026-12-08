/**
 * How Lua files load each other — `require`, a WoW addon's `.toc` list (and the
 * `.xml` files it lists), and the shared addon namespace — as the module graph
 * and the call index read them.
 *
 * Fixtures: test-fixtures/lua/graph (Logic/Wire.lua, Logic/Method.lua and
 * Value.lua copied unchanged from BenAHammond/mobster@017f25b, plus a `.toc`,
 * an `Embeds.xml`, a namespace caller and an orphan) and test-fixtures/lua/require.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { initializeLanguages, initParsers } from '../index.js';
import { TreeSitterLuaAdapter } from './LuaAdapter.js';
import { collectLuaFunctions } from './luaSyntax.js';
import { parseTocFileList, readLuaModule, readTocLoadedFiles, resolveLuaRequire } from './luaModules.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { extractFileImports } from '../../phase/fileImports.js';
import { computeReachability, isTestFile } from '../../phase/reachability.js';
import { luaFunctionIndexFacts } from '../../pipelineAdapters.js';
import { extractFunctionsFromSource } from '../../functionScanner.js';
import type { AST } from '../types.js';

const FIXTURES = path.resolve(__dirname, '../../../test-fixtures/lua');
const GRAPH = path.join(FIXTURES, 'graph');
const REQUIRE = path.join(FIXTURES, 'require');

const adapter = new TreeSitterLuaAdapter();
const parse = (file: string, src: string): Promise<AST> => adapter.parse(file, src);

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

async function moduleOf(src: string) {
  const ast = await parse('x.lua', src);
  const root = getRawNode(ast.root);
  return { reading: readLuaModule(root), functions: collectLuaFunctions(root) };
}

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('require — the imports of a Lua file', () => {
  it('literal requires are imports; a computed require is unresolved, not an import', async () => {
    const ast = await parse('a.lua', [
      'local b = require("lib.b")',
      "local c = require 'lib.c'",
      'local d = require(modName)',
      'local function f() return require("lib.e") end',
    ].join('\n'));
    expect(adapter.extractImports(ast).map((i) => [i.source, i.location.start.line])).toEqual([
      ['lib.b', 1], ['lib.c', 2], ['lib.e', 4],
    ]);
    const fact = extractFileImports(ast, '/p/a.lua', '', 'lua');
    expect(fact.imports).toEqual(['lib.b', 'lib.c', 'lib.e']);
    expect(fact.unresolvedDynamicImports).toEqual([{ line: 3, expression: 'modName' }]);
  });

  it('resolves from the project root, then up from the requiring file, then by a unique path suffix', () => {
    const corpus = new Set([
      '/p/lib/b.lua',
      '/p/lib/pkg/init.lua',
      '/p/sub/lib/local.lua',
      '/p/spec/support/addon.lua',
      '/p/x/dup.lua',
      '/p/y/dup.lua',
    ]);
    expect(resolveLuaRequire('lib.b', '/p/sub/a.lua', corpus, '/p')).toBe('/p/lib/b.lua');
    expect(resolveLuaRequire('lib.pkg', '/p/a.lua', corpus, '/p')).toBe('/p/lib/pkg/init.lua');
    expect(resolveLuaRequire('lib.local', '/p/sub/a.lua', corpus, '/p')).toBe('/p/sub/lib/local.lua');
    // busted's lpath: spec/method_spec.lua runs `require("addon")`.
    expect(resolveLuaRequire('addon', '/p/spec/method_spec.lua', corpus, '/p')).toBe('/p/spec/support/addon.lua');
    // Ambiguous by suffix, or not in the tree at all (a LuaRocks module): external.
    expect(resolveLuaRequire('dup', '/p/a.lua', corpus, '/p')).toBeNull();
    expect(resolveLuaRequire('lpeg', '/p/a.lua', corpus, '/p')).toBeNull();
  });

  it('a required file has an importer in the reachability graph', async () => {
    const files = filesUnder(REQUIRE);
    const facts = await Promise.all(files.map(async (f) => extractFileImports(await parse(f, readFileSync(f, 'utf8')), f, '', 'lua')));
    const graph = computeReachability(facts, { corpusFiles: new Set(files), virtualModules: [], projectRoot: REQUIRE });
    expect(graph.importersOf[path.join(REQUIRE, 'lib/b.lua')]).toEqual([path.join(REQUIRE, 'a.lua')]);
    expect(graph.importersOf[path.join(REQUIRE, 'lib/unused.lua')]).toBeUndefined();
  });
});

describe('what a chunk exposes (the unreferenced-module candidate set)', () => {
  it('a returned module, a namespace write and a global are exposure; local-only side effects are not', async () => {
    expect((await moduleOf('local M = {}\nreturn M')).reading.exposes).toBe(true);
    expect((await moduleOf('local _, ns = ...\nlocal T = {}\nns.T = T')).reading.exposes).toBe(true);
    expect((await moduleOf('local _, ns = ...\nfunction ns.util.f() end')).reading.exposes).toBe(true);
    expect((await moduleOf('function Global() end')).reading.exposes).toBe(true);
    expect((await moduleOf('SomeGlobal = 1')).reading.exposes).toBe(true);
    expect((await moduleOf('local T = {}\nfunction T.f() end\nT.x = 1\nlocal function g() end\ng()')).reading.exposes).toBe(false);
  });

  it('busted spec files are tests', () => {
    expect(isTestFile('/p/spec/store_spec.lua')).toBe(true);
    expect(isTestFile('/p/foo_test.lua')).toBe(true);
    expect(isTestFile('/p/Logic/Store.lua')).toBe(false);
  });
});

describe('.toc — the files a WoW addon loads', () => {
  it('reads the file list: no directives or comments, backslashes and load conditions normalised', () => {
    const toc = '﻿## Interface: 16001\r\n# note\r\n\r\nCore.lua\r\nLogic\\Wire.lua\r\nValue.lua [AllowLoadGameType classic]\r\n';
    expect(parseTocFileList(toc)).toEqual(['Core.lua', 'Logic/Wire.lua', 'Value.lua']);
  });

  it('every file the .toc lists, and every Script its listed .xml names, is loaded; the orphan is not', () => {
    const loaded = readTocLoadedFiles(GRAPH, filesUnder(GRAPH));
    expect(loaded.map((f) => path.relative(GRAPH, f)).sort()).toEqual([
      'Libs/Lib.lua',
      'Logic/Method.lua',
      'Logic/Wire.lua',
      'Report.lua',
      'Value.lua',
    ]);
  });

  it('a tree with no Lua file reads no manifest', () => {
    expect(readTocLoadedFiles(GRAPH, ['/p/a.ts'])).toEqual([]);
  });
});

describe('call edges through the addon namespace', () => {
  it('a call through an alias or through ns names its namespace path; a published function carries it as an alias', async () => {
    const { reading, functions } = await moduleOf([
      'local _, addon = ...',
      'local Method = addon.Method',
      'local util = addon.util',
      'local Value = {}',
      'addon.Value = Value',
      'function Value.mob(p)',
      '  local x = Method.perKill(p)',
      '  return addon.Store.pooled(p), util.isSecret(x), obj:method(), helper()',
      'end',
    ].join('\n'));
    const mob = functions.find((f) => f.name === 'Value.mob')!;
    const links = reading.linksOf(mob);
    expect(links.functionCalls).toEqual(['Method.perKill', 'addon.Store.pooled', 'util.isSecret', 'obj:method', 'helper']);
    expect(links.callSites[0]).toEqual({ callee: 'Method.perKill', line: 7 });
    expect(links.namespaceCalls).toEqual({
      'Method.perKill': 'ns.Method.perKill',
      'addon.Store.pooled': 'ns.Store.pooled',
      'util.isSecret': 'ns.util.isSecret',
    });
    expect(links.callAliases).toEqual(['ns.Value.mob']);
  });

  it('the index rows (audit and index sync) carry the call edges, call lines and requires', async () => {
    const file = path.join(GRAPH, 'Value.lua');
    const src = readFileSync(file, 'utf8');
    const rows = luaFunctionIndexFacts(await parse(file, src), file, src).filter((f) => f.data.name === 'Value.mob');
    const meta = JSON.parse(String(rows[0].data.metadata_json));
    expect(meta.functionCalls).toContain('Method.perKill');
    expect(meta.callSites).toContainEqual({ callee: 'Method.perKill', line: 89 });
    expect(meta.namespaceCalls['Method.perKill']).toBe('ns.Method.perKill');
    expect(meta.callAliases).toEqual(['ns.Value.mob']);

    const methodFile = path.join(GRAPH, 'Logic/Method.lua');
    const synced = extractFunctionsFromSource(readFileSync(methodFile, 'utf8'), methodFile).find((f) => f.name === 'Method.perKill');
    expect((synced?.metadata as any)?.callAliases).toEqual(['ns.Method.perKill']);

    const a = path.join(REQUIRE, 'a.lua');
    const aSrc = readFileSync(a, 'utf8');
    const aRows = luaFunctionIndexFacts(await parse(a, aSrc), a, aSrc).filter((f) => f.data.name === 'main');
    expect(JSON.parse(String(aRows[0].data.metadata_json)).dependencies).toEqual(['lib.b']);
    expect(extractFunctionsFromSource(aSrc, a).find((f) => f.name === 'main')?.dependencies).toEqual(['lib.b']);
  });
});
