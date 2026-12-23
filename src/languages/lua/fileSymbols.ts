/**
 * The Lua `file-symbols` reader: one function symbol per Lua function, with
 * the size and complexity readings the function-metric rules threshold on.
 *
 * Reads the same definition of "a Lua function" as the function index
 * (`collectLuaFunctions`, anonymous callbacks included as `<anonymous>`), so
 * the value a `complexity:>N` search shows and the value
 * `solid/method-complexity` thresholds on are one number. Lua has no
 * parameter types, concern groups or doc tags to carry, so those fields are
 * empty.
 */

import type { FileFunctionSymbol } from '../../facts/symbols.js';
import type { AST } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { collectLuaFunctions } from './luaSyntax.js';
import { largestBlocksWith } from '../tree-sitter/blockStatements.js';
import { LUA_BLOCKS } from './LuaAdapter.js';

/**
 * Every function of one parsed Lua file as a function symbol.
 *
 * @param file - The parsed `.lua` file.
 * @returns One symbol per function in the chunk, in source order.
 */
export function readLuaFileSymbols(file: { readonly file: string; readonly ast: AST }): FileFunctionSymbol[] {
  return collectLuaFunctions(getRawNode(file.ast.root), { anonymous: true }).map((fn) => ({
    kind: 'function',
    file: file.file,
    name: fn.name,
    line: fn.location.start.line,
    column: fn.location.start.column,
    endLine: fn.location.end.line,
    parameterCount: fn.parameters.length,
    parameterNames: [],
    lineCount: fn.location.end.line - fn.location.start.line + 1,
    complexity: fn.complexity,
    concernGroups: [],
    largestBlocks: largestBlocksWith(fn.node, LUA_BLOCKS),
    jsDoc: null,
    isAnonymousOrCallback: false,
  }));
}
