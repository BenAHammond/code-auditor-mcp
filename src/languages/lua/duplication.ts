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

import type { ReaderFile } from '../readerFile.js';
import * as crypto from 'crypto';
import type { CodeBlockBlock, CodeBlockFact, CodeBlockFragment } from '../../facts/codeBlocks.js';
import type { StringLiteralFact } from '../../facts/literals.js';
import { luaCloneBlocks, luaStringLiterals, luaTableFragments } from './luaClones.js';

/**
 * One Lua file's string literals as `StringLiteralFact[]`. `value` is the
 * quoted source text, as for TS; `content` (the text between the delimiters)
 * is what the Lua arm groups on, so `"x"` and `'x'` are the same literal.
 *
 * @param file - The parsed Lua file.
 * @returns One fact per string literal.
 */
export function extractLuaStringLiterals(file: ReaderFile): StringLiteralFact[] {
  return luaStringLiterals(file.ast).map((lit) => ({
    file: file.file,
    value: lit.value,
    content: lit.content,
    line: lit.line,
    column: lit.column,
    enclosingFunction: lit.enclosingFunction,
    isDeclarationMetadata: false,
    isAssertedExpectation: false,
    // The cross-file arm (detectPolicyCrossFileStringLiteral) does not read this flag;
    // string.format templates are left to it unchanged.
    isFormatTemplate: false,
    isUncountedPosition: false,
  }));
}

/**
 * One Lua file's `code-block` facts: its clone candidates as blocks, and its
 * assigned table constructors as object fragments (the shape
 * `dry/similar-expression` compares).
 *
 * @param file - The parsed Lua file.
 * @returns The blocks, then the fragments.
 */
export function extractLuaCodeFacts(file: ReaderFile): CodeBlockFact[] {
  return [...extractLuaCodeBlocks(file), ...extractLuaTableFragments(file)];
}

/**
 * One Lua file's assigned table constructors as `object` fragments: the
 * target is the assignment's left-hand side, the names its keyed fields. No
 * call-chain fragments are emitted for Lua.
 *
 * @param file - The parsed Lua file.
 * @returns One fragment per single-target table assignment.
 */
export function extractLuaTableFragments(file: ReaderFile): CodeBlockFragment[] {
  return luaTableFragments(file.ast).map((t) => ({
    kind: 'fragment',
    file: file.file,
    fragmentKind: 'object',
    target: t.target,
    names: t.names,
    text: t.text,
    start: t.start,
    end: t.end,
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
export function extractLuaCodeBlocks(file: ReaderFile): CodeBlockBlock[] {
  return luaCloneBlocks(file.ast).map((b) => ({
    kind: 'block',
    file: file.file,
    nodeType: b.nodeType,
    start: b.start,
    end: b.end,
    text: b.text,
    hash: crypto.createHash('sha256').update(b.key).digest('hex'),
    structuralSkeleton: b.skeleton,
    lineCount: b.text.split('\n').filter((line) => line.trim().length > 0).length,
    tokenCount: b.bodyTokenCount,
    ...(b.name ? { name: b.name } : {}),
  }));
}
