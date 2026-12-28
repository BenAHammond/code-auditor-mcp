/**
 * The project's test functions, read for reach only.
 *
 * `cross-domain/uncovered-risk` judges which exported functions no test
 * reaches. The default `excludePaths` keep test files out of the run (their
 * findings are not wanted), so the run's own `function-index` holds no test
 * function and reach from tests could not be judged. This reads every corpus
 * file matching the coverage `testGlobs` and keeps its walk roots:
 *  - a TypeScript/JavaScript test file gives one file-level root holding every
 *    call it makes (its test bodies are anonymous callbacks the index never
 *    rows — `extractTestFileRoot`), whether or not the run includes it;
 *  - a Go test file outside the run gives its functions (`TestX` is named, and
 *    holds the calls of its `t.Run` closures); one inside the run is already
 *    in the run's index.
 * Nothing here is ever reported: the rule uses these only as walk roots.
 *
 * A scoped run's corpus is the index plus what the scope imports, and test
 * files are rarely in either; the files beside an edited test are added
 * (`besideEditedTests`), so a helper the edit now calls is read (weakened-test).
 */

import { supportForFile } from './languageSupport.js';
import { readFile, readdir } from 'node:fs/promises';
import * as path from 'node:path';
import { compileGlobList } from '../utils/globLists.js';
import { parseOne } from './parseFile.js';
import type { AstFile, TestFunctionsFact } from './types.js';
import type { FunctionIndexFact } from '../facts/functionIndex.js';

/** Source extensions whose functions the function index reads. */
const INDEXED = /\.(?:[cm]?[jt]sx?|go)$/;

/**
 * The files in the directories of the tests an edit changes: in Go, the same
 * package, where its test helpers are declared.
 *
 * @param editedTests The test files the edit changes (absolute), deleted ones included.
 * @returns Every file beside them; a directory that cannot be listed gives none.
 */
export async function besideEditedTests(editedTests: readonly string[]): Promise<string[]> {
  const dirs = [...new Set(editedTests.map((f) => path.dirname(f)))];
  const listed = await Promise.all(dirs.map((dir) => readdir(dir).then((names) => names.map((n) => path.join(dir, n)), () => [] as string[])));
  return listed.flat();
}

/**
 * Read the test files of a corpus that a run left out.
 *
 * @param corpusFiles Every file of the project (the unfiltered discovery list).
 * @param inRun The files the run analyses (a Go one's functions are already indexed).
 * @param testGlobs The coverage `testGlobs`.
 * @param projectRoot The project root the globs are relative to.
 * @returns Every matching file, and the walk roots read from them.
 */
export async function collectTestFunctions(
  corpusFiles: readonly string[],
  inRun: ReadonlySet<string>,
  testGlobs: readonly string[],
  projectRoot: string | undefined,
): Promise<TestFunctionsFact> {
  const isTest = compileGlobList(testGlobs, projectRoot);
  const files = corpusFiles.filter((f) => INDEXED.test(f) && isTest(f)).sort();
  const functions: FunctionIndexFact[] = [];
  for (const path of files) {
    const testFiles = supportForFile(path).testFiles;
    if (testFiles.indexedInRun && inRun.has(path)) continue;
    let content: string;
    try {
      content = await readFile(path, 'utf8');
    } catch {
      continue;
    }
    const parsed = await parseOne({ path, content }, projectRoot);
    if (!parsed?.ast || !parsed.adapter) continue;
    try {
      functions.push(...testFiles.read(parsed as AstFile));
    } finally {
      parsed.ast.dispose?.();
    }
  }
  return { testGlobs: [...testGlobs], files, functions };
}
