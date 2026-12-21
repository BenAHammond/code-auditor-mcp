/**
 * The TypeScript-family half of the `loop-calls` fact: each call made once per
 * item of a loop, so `loop-queries` can follow it to a query it reaches
 * (`loopCallQueries`). The loop discovery and per-item checks are the ones a
 * query written in the loop gets (`extractLoopCallSites`).
 */

import type { ReaderFile } from '../readerFile.js';
import { extractLoopCallSites } from './dataAccessCandidates.js';
import type { LoopCallFact } from '../../facts/imports.js';

/**
 * Extract the repeating calls of one TypeScript-family file.
 *
 * @param file - The parsed file.
 * @returns One fact per call made once per loop item.
 */
export function extractTsLoopCalls(file: ReaderFile): LoopCallFact[] {
  return extractLoopCallSites(file.ast, file.adapter, file.source).map((site) => ({ file: file.file, ...site }));
}
