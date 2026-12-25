/**
 * Lua raw syntax counts: the "dumb" half of each completeness oracle for this
 * grammar (src/phase/oracles.ts pairs each with its fact measure).
 */
import type { ReaderFile } from '../readerFile.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { countNodeTypes, type SyntaxCount } from '../syntaxCounts.js';

/** code-block (Lua) — count the function and control-flow nodes the Lua
 *  producer emits one block for; exact, not merely an upper bound. */
export const countLuaCodeBlocks = countNodeTypes([
  'function_declaration',
  'function_definition',
  'if_statement',
  'for_statement',
  'while_statement',
  'repeat_statement',
  'do_statement',
]);

/** file-imports (Lua) — count `require` calls whose argument is a literal string,
 *  off the tree. The producer's `imports` array is a deduped set, so a module
 *  required twice is a residual; a computed `require(name)` is not counted.
 *
 * @param file The parsed Lua file whose tree is counted.
 * @returns The number of literal-string `require` calls in the file. */
export function countLuaRequires(file: ReaderFile): number {
  const astFile = file;
  return astFile.adapter.findNodes(astFile.ast, {
    custom: (n) => {
      if (n.type !== 'function_call') return false;
      const raw = getRawNode(n);
      const name = raw.childForFieldName('name');
      const arg = raw.childForFieldName('arguments')?.namedChildren.find((c) => c.type !== 'comment');
      return name?.type === 'identifier' && name.text === 'require' && arg?.type === 'string' &&
        (arg.childForFieldName('content')?.text ?? '').length > 0;
    },
  }).length;
}

/** Lua file-symbols — count Lua `function_declaration` + `function_definition`
 *  nodes: every function the chunk defines, named or anonymous, which is
 *  exactly the set the producer emits. */
export const countLuaFunctions = countNodeTypes(['function_declaration', 'function_definition']);


/** Lua's raw syntax counts, by the oracle they serve. */
export const LUA_SYNTAX_COUNTS: Readonly<Record<string, SyntaxCount>> = {
  codeBlocks: countLuaCodeBlocks,
  requires: countLuaRequires,
  functions: countLuaFunctions,
};
