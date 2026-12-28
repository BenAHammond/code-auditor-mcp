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
import type { AstFile, TestFunctionsFact, TestSupportModule } from './types.js';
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
  return filesInDirs(editedTests.map((f) => path.dirname(f)));
}

/** Every entry of the directories (absolute); a directory that cannot be listed gives none. */
async function filesInDirs(dirs: readonly string[]): Promise<string[]> {
  const unique = [...new Set(dirs)];
  const listed = await Promise.all(unique.map((dir) => readdir(dir).then((names) => names.map((n) => path.join(dir, n)), () => [] as string[])));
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
 * What each project module the edited tests import hands on from packages:
 * names re-exported directly (`export { screen } from '@testing-library/react'`)
 * or imported from a package and exported (`import { render as r } from 'x';
 * export { r as render }`), a whole-package `export *`, and its own exports.
 * Only modules that re-export a package are listed.
 *
 * @param editedTests The test files the edit changes (absolute).
 * @param corpusFiles Every file of the project.
 * @param projectRoot The project root.
 * @returns One entry per such module, sorted by file.
 */
export async function collectTestSupportModules(
  editedTests: readonly string[],
  corpusFiles: readonly string[],
  projectRoot: string | undefined,
): Promise<TestSupportModule[]> {
  const imports = new Map<string, string[]>();
  for (const test of editedTests) {
    // A test the edit deletes is gone from disk: it imports nothing now.
    let content: string;
    try {
      content = await readFile(test, 'utf8');
    } catch {
      continue;
    }
    imports.set(test, (await readModule(test, content, projectRoot, (m) => m.importInfo.map((i) => i.source))) ?? []);
  }
  // A scoped run's corpus leaves out excluded directories (`__tests__/`): list
  // the ones the tests' relative imports point into, so their modules resolve.
  // `./utils` may be `utils.ts` beside its directory or `utils/index.ts` in it; `..` is a directory itself.
  const pointedInto = [...imports].flatMap(([test, sources]) => sources.filter((s) => s.startsWith('.'))
    .flatMap((s) => [path.resolve(path.dirname(test), s), path.resolve(path.dirname(test), path.dirname(s))]));
  const known = new Set([...corpusFiles, ...await filesInDirs(pointedInto)]);
  const candidates = new Set<string>();
  for (const [test, sources] of imports) {
    for (const source of sources) {
      const resolved = supportForFile(test).resolveImport?.(source, test, known, projectRoot, undefined);
      if (resolved?.kind === 'in-repo' && resolved.path !== test) candidates.add(resolved.path);
    }
  }
  const out: TestSupportModule[] = [];
  for (const file of [...candidates].sort()) {
    // An unreadable module is not shown to be support, so its calls stay the subject.
    let content: string;
    try {
      content = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    // A tsconfig alias (`@app/testing`) looks like a package but is project code.
    const support = supportForFile(file);
    const isPackage = (s: string | undefined): boolean => s !== undefined && support.isPackageSpecifier(s) && !support.isPathsAlias?.(s, file);
    const entry = await readModule(file, content, projectRoot, (m): TestSupportModule => {
      const fromPackage = new Set(m.importInfo.filter((i) => isPackage(i.source)).flatMap((i) => i.specifiers.map((sp) => sp.alias ?? sp.name)));
      const handedOn = (e: ExportInfo): boolean => isPackage(e.source) || (e.source === undefined && fromPackage.has(e.local ?? e.name));
      return {
        file,
        packageNames: m.exports.filter((e) => e.name !== '*' && handedOn(e)).map((e) => e.name),
        packageStar: m.exports.some((e) => e.name === '*' && isPackage(e.source)),
        localStar: m.exports.some((e) => e.name === '*' && e.source !== undefined && !isPackage(e.source)),
        ownNames: m.exports.filter((e) => e.name !== '*' && !handedOn(e)).map((e) => e.name),
      };
    });
    if (entry && (entry.packageStar || entry.packageNames.length > 0)) out.push(entry);
  }
  return out;
}

/** Parse one module and hand its imports and exports to `read`; undefined when it does not parse. */
async function readModule<T>(
  file: string,
  content: string,
  projectRoot: string | undefined,
  read: (m: { importInfo: ImportInfo[]; exports: ExportInfo[] }) => T,
): Promise<T | undefined> {
  const parsed = await parseOne({ path: file, content }, projectRoot);
  if (!parsed?.ast || !parsed.adapter) return undefined;
  try {
    const importInfo = parsed.adapter.extractImports(parsed.ast);
    return read({ importInfo, exports: parsed.adapter.extractExports(parsed.ast) });
  } finally {
    parsed.ast.dispose?.();
  }
}
