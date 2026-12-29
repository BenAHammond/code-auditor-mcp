/**
 * What TypeScript and JavaScript supply to the phase's cross-file steps: module
 * and call resolution, deprecation and dependency judges, imported-validator
 * and promise-returning surfaces, and how their test files are read.
 */
import path from 'node:path';
import type { LanguageSupport } from '../languageSupportTypes.js';
import { resolveSpecifier, makeHeritageResolver } from './specifierResolution.js';
import { extractTestFileRoot } from '../readers/functionIndex.js';
import { isPackageSpecifier } from './moduleSpecifier.js';
import { isTsconfigPathsAlias, nearestTsconfigAliases } from './importClassification.js';
import { tsGuardSurface } from './importedGuards.js';
import { TsDependencyJudge, isWorkspacePackage } from './dependencyJudge.js';
import { TsDeprecationNotes } from './deprecationNotes.js';
import { TS_MODULE_SYSTEM } from './moduleSystem.js';
import { buildTsCallResolver } from './callResolution.js';
import { TYPESCRIPT_IDIOMS } from './idioms.js';
import { asyncFloatingCalls } from './floatingPromises.js';

/** TypeScript's support; also the entry for a language with none of its own. */
export const TYPESCRIPT_SUPPORT: LanguageSupport = {
  language: 'typescript',
  idioms: TYPESCRIPT_IDIOMS,
  resolveImport: resolveSpecifier,
  heritageFields: makeHeritageResolver,
  modules: (options) => ({
    resolve(dep, sourceFile) {
      const { classification, resolvedPath } = TS_MODULE_SYSTEM.classify(dep, sourceFile, {
        corpusFiles: options.corpusFiles,
        virtualModules: options.virtualModules,
        pathAliases: options.tsconfigAliases,
        projectRoot: options.projectRoot,
      });
      return classification === 'internal-resolved' && resolvedPath ? [resolvedPath] : [];
    },
  }),
  calls: (inputs) => buildTsCallResolver(inputs.functions, inputs.importSpecifiers, inputs.exportSymbols, inputs.projectRoot),
  deprecations: () => new TsDeprecationNotes(),
  dependencies: () => new TsDependencyJudge(),
  methodsReachableByName: false,
  isPackageSpecifier: (specifier) => isPackageSpecifier(specifier),
  isPathsAlias: (specifier, importer) => isTsconfigPathsAlias(specifier, nearestTsconfigAliases(path.dirname(importer))),
  isWorkspacePackage,
  fillPackageConstants: (template) => template,
  guardSurface: (exportFacts, projectRoot, scoped) => tsGuardSurface(exportFacts, projectRoot, scoped),
  promiseReturning: (calls, projectRoot) => asyncFloatingCalls(calls, projectRoot),
  testFiles: { indexedInRun: false, read: (file) => extractTestFileRoot(file) },
  modulePaths: () => [],
  bindingScope: () => null,
};
