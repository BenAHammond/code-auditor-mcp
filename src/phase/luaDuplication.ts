/**
 * The `lua` producers of the two facts the duplication rules read:
 * `string-literals` and `code-block`.
 *
 * Both project the Lua readings in `src/languages/lua/luaClones.ts` onto the
 * same fact shapes the TS producers emit, so `duplicate-string-literal` and
 * `dry/duplicate` read Lua from the facts they already declare. The Lua arms of
 * those rules (`src/phase/rules/dry.ts`) compare across files; every other
 * consumer of the two facts skips Lua files, because none of them declares
 * `lua` in its `needs.formats`.
 */

import * as crypto from 'crypto';
import type { AstFile, CodeBlockBlock, StringLiteralFact } from './types.js';
import { luaCloneBlocks, luaStringLiterals } from '../languages/lua/luaClones.js';

/**
 * One Lua file's string literals as `StringLiteralFact[]`. `value` is the
 * quoted source text, as for TS; `content` (the text between the delimiters)
 * is what the Lua arm groups on, so `"x"` and `'x'` are the same literal.
 *
 * @param file - The parsed Lua file.
 * @returns One fact per string literal.
 */
export function extractLuaStringLiterals(file: AstFile): StringLiteralFact[] {
  return luaStringLiterals(file.ast).map((lit) => ({
    file: file.file,
    value: lit.value,
    content: lit.content,
    line: lit.line,
    column: lit.column,
    enclosingFunction: lit.enclosingFunction,
    isDeclarationMetadata: false,
    isAssertedExpectation: false,
    // The Lua arm (detectLuaDuplicateStringLiteral) does not read this flag;
    // string.format templates are left to it unchanged.
    isFormatTemplate: false,
    isUncountedPosition: false,
  }));
}

/**
 * One Lua file's clone candidates as `code-block` blocks. `hash` is the SHA-256
 * of the candidate's token key (parameters + body for a function, the whole
 * statement otherwise), so whitespace, comments and a function's name never
 * decide whether two copies match.
 *
 * @param file - The parsed Lua file.
 * @returns One block per function / control-flow statement.
 */
export function extractLuaCodeBlocks(file: AstFile): CodeBlockBlock[] {
  return luaCloneBlocks(file.ast).map((b) => ({
    kind: 'block',
    file: file.file,
    nodeType: b.nodeType,
    start: b.start,
    end: b.end,
    text: b.text,
    hash: crypto.createHash('sha256').update(b.key).digest('hex'),
    // The structural rules do not read Lua; no skeleton is computed for it.
    structuralSkeleton: '',
    lineCount: b.text.split('\n').filter((line) => line.trim().length > 0).length,
    tokenCount: b.bodyTokenCount,
    ...(b.name ? { name: b.name } : {}),
  }));
}
