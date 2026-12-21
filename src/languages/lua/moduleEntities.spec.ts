/**
 * The `lua` producer of `cross-language-entities` and the cycle rules over it:
 * one module entity per Lua file, linked file → file through the addon namespace
 * and `require`.
 *
 * Fixture sources: test-fixtures/lua/graph (Prices.lua, Value.lua and
 * Logic/Method.lua copied unchanged from BenAHammond/mobster@017f25b; Report.lua),
 * read here and given synthetic `/p/...` paths, so the fixture's on-disk
 * location plays no part in the reading.
 */
import type { ReaderFile } from '../readerFile.js';
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { initializeLanguages, initParsers } from '../index.js';
import { TreeSitterLuaAdapter } from './LuaAdapter.js';
import { extractLuaModuleEntities } from './moduleEntities.js';
import { fileProducerFor, CORPUS_PRODUCERS } from '../../phase/producers.js';
import { dependencyGraphRules } from '../../phase/rules/dependencyGraph.js';
import type { Entity } from '../../facts/entities.js';
import type { Finding } from '../../phase/types.js';

const GRAPH = path.resolve(__dirname, '../../../test-fixtures/lua/graph');
const adapter = new TreeSitterLuaAdapter();

async function luaFile(file: string, source: string): Promise<ReaderFile> {
  const ast = await adapter.parse(file, source);
  return { file, source, ast, adapter, format: 'lua' } as unknown as ReaderFile;
}

/** Entities for `{ '/p/x.lua': source }`. */
async function entitiesOf(files: Record<string, string>): Promise<Entity[]> {
  const out: Entity[] = [];
  for (const [file, source] of Object.entries(files)) out.push(...extractLuaModuleEntities(await luaFile(file, source)));
  return out;
}

const fixture = (rel: string): string => readFileSync(path.join(GRAPH, rel), 'utf8');

async function run(ruleId: string, entities: Entity[]): Promise<Finding[]> {
  const rule = dependencyGraphRules.find((r) => r.id === ruleId)!;
  return [...(await rule.analyze({
    facts: {
      'cross-language-entities': entities,
      'module-links': CORPUS_PRODUCERS['module-links'].process({ 'cross-language-entities': entities }, { projectRoot: '/p' }),
    },
    formats: rule.needs.formats,
    thresholds: {},
    projectRoot: '/p',
  } as never))];
}

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('the lua producer of cross-language-entities', () => {
  it('is registered and emits one exported module entity per file, carrying its links', async () => {
    const file = await luaFile('/p/Prices.lua', fixture('Prices.lua'));
    const producer = fileProducerFor('cross-language-entities', 'lua');
    expect(producer).toBeDefined();
    const [entity] = producer!.process(file) as Entity[];
    expect(entity).toMatchObject({ id: 'lua:module:/p/Prices.lua', name: 'Prices.lua', language: 'lua', type: 'module', file: '/p/Prices.lua' });
    expect(entity.metadata?.isExported).toBe(true);
    expect(entity.metadata?.luaModule?.uses).toContain('ns.Value.invalidate');
    expect(entity.metadata?.luaModule?.publishes).toContain('ns.Prices');
    expect(JSON.parse(JSON.stringify(entity))).toEqual(entity);
  });
});

describe('circular-dependency over Lua modules', () => {
  it('Namespace cycle reported: Prices calls ns.Value.invalidate, Value refers to ns.Prices.value', async () => {
    const entities = await entitiesOf({
      '/p/Prices.lua': fixture('Prices.lua'),
      '/p/Value.lua': fixture('Value.lua'),
      '/p/Logic/Method.lua': fixture('Logic/Method.lua'),
    });
    const cycles = await run('circular-dependency', entities);
    expect(cycles).toHaveLength(1);
    expect(cycles[0].message).toMatch(/Prices\.lua/);
    expect(cycles[0].message).toMatch(/Value\.lua/);
    expect(cycles[0].message).not.toMatch(/Method\.lua/);
    expect(cycles[0].file.startsWith('/p/')).toBe(true);
    expect(cycles[0].resolution?.action).toBe('break-cycle');
  });

  it('a require cycle is a cycle', async () => {
    const entities = await entitiesOf({
      '/p/a.lua': 'local b = require("lib.b")\nreturn { run = b.run }\n',
      '/p/lib/b.lua': 'local M = {}\nfunction M.run() return require("a") end\nreturn M\n',
    });
    const [cycle] = await run('circular-dependency', entities);
    expect(cycle.message).toBe('a.lua → lib/b.lua');
  });

  it('Acyclic addon clean: namespace and require edges that close no loop report nothing', async () => {
    const entities = await entitiesOf({
      '/p/Value.lua': fixture('Value.lua'),
      '/p/Logic/Method.lua': fixture('Logic/Method.lua'),
      '/p/Report.lua': fixture('Report.lua'),
      '/p/a.lua': 'local b = require("lib.b")\nreturn b\n',
      '/p/lib/b.lua': 'return {}\n',
    });
    for (const id of ['circular-dependency', 'orphaned-nodes', 'tight-coupling']) {
      expect(await run(id, entities), id).toEqual([]);
    }
  });

  it('the cycle rules declare lua; the coupling and orphan rules do not', () => {
    const declares = Object.fromEntries(dependencyGraphRules.map((r) => [r.id, (r.needs.formats as readonly string[]).includes('lua')]));
    expect(declares).toEqual({
      'circular-dependency': true,
      'tight-coupling': false,
      'orphaned-nodes': false,
    });
  });
});
