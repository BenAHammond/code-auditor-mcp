/**
 * The `lua` producer of `cross-language-entities`: one `module` entity per Lua
 * file, carrying the file's module links (the addon-namespace paths it defines
 * and reads, and its literal `require` names).
 *
 * The dependency-graph rules (`src/phase/rules/dependencyGraph.ts`) resolve these
 * links file → file (`resolveLuaModuleEdges`) and run the same cycle detection
 * they run over TypeScript and Go. Lua gets file-level nodes, not function-level
 * ones, because its module dependencies do not reduce to function calls: in
 * mobster@017f25b, Prices.lua calls `ns.Value.invalidate()`, and Value.lua refers
 * back to Prices only as a value (`price = ns.Prices.value`). That is a cycle
 * between the two files, but no chain of calls between functions closes it.
 *
 * A Lua module entity is marked exported, so it is never an orphaned-nodes
 * candidate. Whether a Lua file is referenced at all is unreferenced-module's
 * reading, from the `file-imports` fact.
 */

import type { ReaderFile } from '../readerFile.js';
import path from 'node:path';
import type { Entity } from '../../facts/entities.js';
import { readLuaModule } from './luaModules.js';
import { getRawNode } from '../tree-sitter/rawNode.js';

/** The entity id of a Lua file's module node. */
export function luaModuleEntityId(file: string): string {
  return `lua:module:${file}`;
}

/**
 * One Lua file's module entity.
 *
 * @param file - The parsed Lua file.
 * @returns A single `module` entity.
 */
export function extractLuaModuleEntities(file: ReaderFile): Entity[] {
  const lua = readLuaModule(getRawNode(file.ast.root));
  return [{
    id: luaModuleEntityId(file.file),
    name: path.basename(file.file),
    language: 'lua',
    file: file.file,
    type: 'module',
    signature: '',
    parameters: [],
    calls: [],
    calledBy: [],
    visibility: 'public',
    startLine: 1,
    endLine: file.source.split('\n').length,
    purpose: '',
    context: '',
    searchTokens: [],
    metadata: {
      isExported: true,
      isModule: true,
      luaModule: {
        publishes: lua.publishes,
        uses: lua.uses,
        requires: [...new Set(lua.requires.map((r) => r.specifier))],
      },
    },
  }];
}
