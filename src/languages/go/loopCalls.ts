/**
 * The Go `loop-calls` producer: each call a loop makes once per item of some
 * data (see goLoopRepeats.ts for the loops that don't). Whether the called
 * function runs a query is settled at the corpus stage (see loopCallQueries.ts),
 * where every file's functions are known.
 */

import type { ReaderFile } from '../readerFile.js';
import type { ASTNode } from '../types.js';
import { goRepeatingLoops } from './goLoopRepeats.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import type { LoopCallFact } from '../../facts/imports.js';
import { loopIsNotAnNPlusOne } from '../readers/dataAccessCandidates.js';
import { loopPasses } from '../dataAccess/loopRepetition.js';

/** The loops of the innermost function literal around `call`, or all of them.
 *  A literal that loops on its own is a worker the outer loop starts
 *  (`for range n { go func() { for ctx.Err() == nil { … } }() }`). */
function ownLoops(call: ASTNode, loops: readonly ASTNode[]): readonly ASTNode[] {
  let literal = call.parent;
  while (literal && literal.type !== 'func_literal') literal = literal.parent;
  const own = literal ? loops.filter((loop) => loop.range[0] >= literal.range[0]) : [];
  return own.length > 0 ? own : loops;
}

/**
 * Extract one Go file's per-item loop calls.
 *
 * @param file - The parsed Go file.
 * @returns One fact per call by name or selector path inside a loop over data.
 */
export function extractGoLoopCalls(file: ReaderFile): LoopCallFact[] {
  const out: LoopCallFact[] = [];
  for (const call of file.adapter.findNodes(file.ast, { type: 'call_expression' })) {
    const callee = getRawNode(call).childForFieldName('function');
    if (callee?.type !== 'identifier' && callee?.type !== 'selector_expression') continue;
    const loops = goRepeatingLoops(call);
    if (!ownLoops(call, loops).some((loop) => file.adapter.describeLoop(loop).walks === 'data')) continue;
    if (loopIsNotAnNPlusOne(loops[0], file.adapter, file.source, call)) continue;
    out.push({
      file: file.file,
      line: callee.startPosition.row + 1,
      column: callee.startPosition.column + 1,
      call: callee.text.replace(/\s+/g, ''),
      loopLine: loops[0].location.start.line,
      depth: loops.length,
      invariant: !loopPasses(call, [loops[0]], file.adapter, file.source)[0].argumentsVary,
    });
  }
  return out;
}
