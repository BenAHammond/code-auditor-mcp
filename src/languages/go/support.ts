/**
 * What Go supplies to the phase's cross-file steps: package-directory module
 * resolution over go.mod, call resolution through package bindings, its
 * deprecation and dependency judges, and package-constant filling for SQL.
 */
import path from 'node:path';
import type { LanguageSupport } from '../languageSupportTypes.js';
import { extractFunctionIndex } from '../readers/functionIndex.js';
import { fillGoPackageNames } from './goSqlSafety.js';
import { GoDependencyJudge } from './dependencyJudge.js';
import { GoDeprecationNotes } from './deprecationNotes.js';
import { readGoModules, resolveGoImport } from './goModules.js';
import { buildGoCallResolver } from './callResolution.js';
import { GO_IDIOMS } from './idioms.js';
import { GO_POLICY } from './policy.js';

/** The extension of a Go source file: the files one package directory groups. */
const GO_FILE_EXTENSION = '.go';

/** Go's support. */
export const GO_SUPPORT: LanguageSupport = {
  language: 'go',
  idioms: GO_IDIOMS,
  policy: GO_POLICY,
  modules: (options) => {
    // A package is a directory: an import names every file of one.
    const filesByDir = new Map<string, string[]>();
    for (const f of options.corpusFiles) {
      if (path.extname(f) !== GO_FILE_EXTENSION) continue;
      const dir = path.dirname(f);
      const files = filesByDir.get(dir);
      if (files) files.push(f);
      else filesByDir.set(dir, [f]);
    }
    const modules = filesByDir.size === 0 ? [] : options.moduleRoots ?? readGoModules(options.projectRoot, options.corpusFiles);
    return { resolve: (dep, sourceFile) => resolveGoImport(dep, modules, filesByDir, sourceFile) };
  },
  calls: (inputs) => buildGoCallResolver(
    inputs.functions,
    inputs.packageBindings,
    readGoModules(inputs.projectRoot, inputs.packageBindings.map((b) => b.file)),
  ),
  deprecations: () => new GoDeprecationNotes(),
  dependencies: () => new GoDependencyJudge(),
  methodsReachableByName: true,
  // Go modules forbid relative imports: every other path names a package.
  isPackageSpecifier: (specifier) => !specifier.startsWith('.'),
  fillPackageConstants: (template, constantSql) => fillGoPackageNames(template, constantSql),
  testFiles: { indexedInRun: true, read: (file) => extractFunctionIndex(file) },
  modulePaths: (projectRoot, files) => readGoModules(projectRoot, files).map((m) => m.path),
  bindingScope: (file) => path.dirname(file),
};
