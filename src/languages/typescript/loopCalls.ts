/**
 * The TypeScript-family half of the `loop-calls` fact: each call made once per
 * item of a loop, so `loop-queries` can follow it to a query it reaches
 * (`loopCallQueries`). The loop discovery and per-item checks are the shared
 * ones a query written in the loop gets.
 */
import type { AST, LanguageAdapter } from '../types.js';
import type { ReaderFile } from '../readerFile.js';
import type { LoopCallFact } from '../../facts/imports.js';
import {
  collectTransactionWrappedFunctions,
  findEnclosingLoop,
  loopIsNotAnNPlusOne,
  loopIsOneTransaction,
} from '../readers/dataAccessCandidates.js';
import { loopPasses, repeatsPerItem } from '../dataAccess/loopRepetition.js';
import { resolveCallExpression } from '../dependencyExtractor.js';
import { branchesOnOneElement } from './elementLiteralBranch.js';
import { buildImportMap } from './importMap.js';

/** A call made in a loop that runs once per item, named as the function index
 *  names it (`declaredFunctionCalls` / `resolveCallExpression`). */
export interface LoopCallSite {
  readonly line: number;
  readonly column: number;
  readonly call: string;
  readonly loopLine: number;
  readonly depth: number;
  /** No argument of the call changes from pass to pass of its innermost loop. */
  readonly invariant: boolean;
}

/**
 * The calls made once per item of a loop: the same loop
 * discovery and per-item checks a query written in the loop gets (language
 * loops and iterator callbacks; literal, batch-step and retry passes do not
 * repeat), and some loop around it walks data, so `loop-queries` can follow
 * the call to a query it reaches.
 *
 * @param ast - The parsed file.
 * @param adapter - The file's language adapter.
 * @param sourceCode - The file's source.
 * @returns One site per repeating call.
 */
export function extractLoopCallSites(ast: AST, adapter: LanguageAdapter, sourceCode: string): LoopCallSite[] {
  const importMap = buildImportMap(ast.root, sourceCode);
  const transactionWrapped = collectTransactionWrappedFunctions(ast, adapter, sourceCode);
  const out: LoopCallSite[] = [];
  for (const node of adapter.findNodes(ast, { custom: (n) => adapter.callTarget(n) !== null })) {
    const callee = node.children?.[0];
    if (!callee || (!adapter.isIdentifier(callee) && adapter.memberAccess(callee) === null)) continue;
    const enclosing = findEnclosingLoop(node, adapter, sourceCode);
    if (!enclosing) continue;
    const passes = loopPasses(node, enclosing.loops, adapter, sourceCode);
    if (!repeatsPerItem(passes, false)) continue;
    // A loop that walks no data (`while (running)`, a polling worker claiming
    // its next job) repeats a call per pass, not per item of anything.
    if (!passes.some((pass) => pass.walks === 'data')) continue;
    if (branchesOnOneElement(node, enclosing.loopNode)) continue;
    // A loop the caller runs inside a database transaction is one unit of work,
    // as it is for a query written in the loop (unless the loop prepares).
    if (loopIsOneTransaction(enclosing.loopNode, transactionWrapped, adapter, ast.filePath, sourceCode)) continue;
    // A loop exempt for a query written in its body is exempt for a call that
    // reaches one elsewhere: an LLM pipeline step, a queue consumer's message.
    if (loopIsNotAnNPlusOne(enclosing.loopNode, adapter, sourceCode, node)) continue;
    const call = resolveCallExpression(node, importMap, sourceCode, adapter)?.callee;
    if (!call) continue;
    out.push({
      line: callee.location.start.line,
      column: callee.location.start.column,
      call,
      loopLine: enclosing.loopNode.location.start.line,
      depth: enclosing.depth,
      invariant: !passes[0].argumentsVary,
    });
  }
  return out;
}

/**
 * Extract the repeating calls of one TypeScript-family file.
 *
 * @param file - The parsed file.
 * @returns One fact per call made once per loop item.
 */
export function extractTsLoopCalls(file: ReaderFile): LoopCallFact[] {
  return extractLoopCallSites(file.ast, file.adapter, file.source).map((site) => ({ file: file.file, ...site }));
}
