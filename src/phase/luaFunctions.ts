/**
 * The `lua-functions` producer: one size/complexity reading per Lua function.
 *
 * Reads the same definition of "a Lua function" as the function index
 * (`luaSyntax.collectLuaFunctions`, anonymous callbacks included as
 * `<anonymous>`), so the value a `complexity:>N` search shows and the value
 * `solid/method-complexity` thresholds on are one number. The tree dies with
 * the file; the rules read only this data.
 */

import type { AstFile, LuaFunctionFact } from './types.js';
import { getRawNode } from '../languages/tree-sitter/rawNode.js';
import { collectLuaFunctions } from '../languages/lua/luaSyntax.js';

/**
 * Project every function of one parsed Lua file to its readings.
 *
 * @param file - The parsed `.lua` file.
 * @returns One fact per function in the chunk, in source order.
 */
export function extractLuaFunctions(file: AstFile): LuaFunctionFact[] {
  return collectLuaFunctions(getRawNode(file.ast.root), { anonymous: true }).map((fn) => ({
    file: file.file,
    name: fn.name,
    line: fn.location.start.line,
    column: fn.location.start.column,
    complexity: fn.complexity,
    lineCount: fn.location.end.line - fn.location.start.line + 1,
    parameterCount: fn.parameters.length,
  }));
}
