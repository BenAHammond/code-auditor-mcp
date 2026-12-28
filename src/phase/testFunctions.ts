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
import type { ExportInfo, ImportInfo } from '../languages/types.js';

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

/**
 * The test-support modules among those the edited tests import or sit beside:
 * project (non-test) modules that re-export a package, directly
 * (`export * from '@testing-library/react'`) or by exporting a name they
 * import from one (`import { render } from 'x'; export { render }`).
 *
 * @param editedTests The test files the edit changes (absolute).
 * @param beside The files in those tests' directories.
 * @param corpusFiles Every file of the project.
 * @param testGlobs The coverage `testGlobs`.
 * @param projectRoot The project root.
 * @returns The support modules' absolute paths, sorted.
 */
export async function collectTestSupportModules(
  editedTests: readonly string[],
  beside: readonly string[],
  corpusFiles: readonly string[],
  testGlobs: readonly string[],
  projectRoot: string | undefined,
): Promise<string[]> {
  const isTest = compileGlobList(testGlobs, projectRoot);
  const known = new Set([...corpusFiles, ...beside]);
  const candidates = new Set(beside.filter((f) => INDEXED.test(f) && !isTest(f)));
  for (const test of editedTests) {
    // A test the edit deletes is gone from disk: it imports nothing now.
    let content: string;
    try {
      content = await readFile(test, 'utf8');
    } catch {
      continue;
    }
    for (const source of (await readModule(test, content, projectRoot, (m) => m.imports)) ?? []) {
      const resolved = supportForFile(test).resolveImport?.(source, test, known, projectRoot, undefined);
      if (resolved?.kind === 'in-repo' && !isTest(resolved.path)) candidates.add(resolved.path);
    }
  }
  const support: string[] = [];
  for (const file of candidates) {
    // An unreadable module is not shown to be support, so its calls stay the subject.
    let content: string;
    try {
      content = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    const isPackage = (s: string | undefined): boolean => s !== undefined && supportForFile(file).isPackageSpecifier(s);
    const reexports = await readModule(file, content, projectRoot, (m) => {
      const fromPackage = new Set(m.importInfo.filter((i) => isPackage(i.source)).flatMap((i) => i.specifiers.map((sp) => sp.alias ?? sp.name)));
      return m.exports.some((e) => isPackage(e.source) || (e.source === undefined && fromPackage.has(e.name)));
    });
    if (reexports) support.push(file);
  }
  return support.sort();
}

/** Parse one module and hand its imports and exports to `read`; undefined when it does not parse. */
async function readModule<T>(
  file: string,
  content: string,
  projectRoot: string | undefined,
  read: (m: { imports: string[]; importInfo: ImportInfo[]; exports: ExportInfo[] }) => T,
): Promise<T | undefined> {
  const parsed = await parseOne({ path: file, content }, projectRoot);
  if (!parsed?.ast || !parsed.adapter) return undefined;
  try {
    const importInfo = parsed.adapter.extractImports(parsed.ast);
    return read({ imports: importInfo.map((i) => i.source), importInfo, exports: parsed.adapter.extractExports(parsed.ast) });
  } finally {
    parsed.ast.dispose?.();
  }
}
