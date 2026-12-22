/**
 * Lua half of the `file-imports` fact, read through `readLuaModule`: the
 * literal `require("x")` names are the imports, a computed `require(name)` is
 * an unresolved dynamic import, and `hasExports` is whether the chunk exposes
 * anything (a returned module, a namespace write, a global).
 */
import type { AST } from '../types.js';
import type { FileImportsFact } from '../../facts/imports.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { readLuaModule } from './luaModules.js';

/**
 * A Lua file's imports fact.
 * @param ast - The parsed file.
 * @param filePath - The file's path.
 * @returns The fact.
 */
export function luaFileImports(ast: AST, filePath: string): FileImportsFact {
  const lua = readLuaModule(getRawNode(ast.root));
  return {
    file: filePath,
    imports: [...new Set(lua.requires.map((r) => r.specifier))],
    hasExports: lua.exposes,
    unresolvedDynamicImports: lua.computedRequires.map((r) => ({ line: r.line, expression: r.expression })),
  };
}
