/**
 * `unreferenced-module` on a scoped (changed/files/git) run.
 *
 * A scoped run builds the import graph from the scoped subset only, so a module
 * whose importer lies outside the scope has no entry in `importersOf`. Reporting
 * "no importer resolved from this tree" there is a claim the evidence cannot
 * support. Reproduced in the field: `src/task/move.ts` reported unreferenced on a
 * scope that excluded `src/task/index.ts`, the file that imports it.
 *
 * The three cases pinned here:
 *   1. a module imported only from outside the scope → no finding on a scoped run;
 *   2. that module instead surfaces as a `partial-import-graph` unproven module
 *      saying the view was partial;
 *   3. a module with no importer anywhere → still reported on a whole-repository
 *      run (the fix must not quiet the rule).
 */

import { describe, it, expect } from 'vitest';
import { unreferencedModuleRule } from '../phase/rules/unreferencedModule.js';
import { CORPUS_PRODUCERS } from '../phase/producers.js';
import { computeUnprovenModules } from '../phase/reachability.js';
import type { FileImportsFact } from '../facts/imports.js';

const MOVE = '/repo/src/task/move.ts';
const INDEX = '/repo/src/task/index.ts';
const ORPHAN = '/repo/src/task/orphan.ts';

/** `index.ts` imports `move.ts` (index is the only importer); `orphan.ts` has no importer anywhere. */
const indexImportsMove: FileImportsFact = { file: INDEX, imports: ['./move.js'], hasExports: true, unresolvedDynamicImports: [] };
const move: FileImportsFact = { file: MOVE, imports: [], hasExports: true, unresolvedDynamicImports: [] };
const orphan: FileImportsFact = { file: ORPHAN, imports: [], hasExports: true, unresolvedDynamicImports: [] };

function run(fileImports: FileImportsFact[], scoped: boolean) {
  const reachability = CORPUS_PRODUCERS['reachability'].process(
    { 'file-imports': fileImports },
    { scoped, projectRoot: '/repo', corpusFiles: [INDEX, MOVE, ORPHAN] },
  );
  const findings = unreferencedModuleRule.analyze({
    projectRoot: '/repo',
    facts: { 'file-imports': fileImports, reachability },
    formats: ['typescript', 'tsx', 'javascript', 'go'],
    thresholds: {},
  });
  return { reachability, findings, unproven: computeUnprovenModules(fileImports, reachability) };
}

describe('unreferenced-module — scoped runs read a partial graph', () => {
  it('reports no finding for a module whose only importer lies outside the scope', () => {
    const { findings } = run([move], true);
    expect(findings.filter((f) => f.file === MOVE)).toEqual([]);
  });

  it('says the view was partial instead of reporting an absence of referrers', () => {
    const { reachability, unproven } = run([move], true);
    expect(reachability.scoped).toBe(true);
    const m = unproven.find((u) => u.file === MOVE);
    expect(m?.cause).toBe('partial-import-graph');
    expect(m?.reason).toContain('partial');
    expect(m?.reason).toContain('scoped run');
  });

  it('still reports a module with no importer anywhere on a whole-repository run', () => {
    const { reachability, findings, unproven } = run([indexImportsMove, move, orphan], false);
    expect(reachability.scoped).toBe(false);
    expect(findings.map((f) => f.file)).toContain(ORPHAN);
    // The imported module is clean on the whole graph — proof the importer edge resolves.
    expect(findings.map((f) => f.file)).not.toContain(MOVE);
    expect(unproven).toEqual([]);
  });

  it('clears when the importing file is brought into the scope', () => {
    const { reachability } = run([indexImportsMove, move], true);
    expect(reachability.importersOf[MOVE]).toEqual([INDEX]);
  });
});
