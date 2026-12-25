/**
 * The TypeScript / JavaScript module system: specifier classification
 * (relative paths, tsconfig `paths`, packages, virtual modules), the paths a
 * file's relative imports could name, `import()` / `require()` loads, and
 * what tsconfig.json / package.json declare. Shared code reaches it through
 * the adapter's `moduleSystem` capability.
 */
import type { ModuleSystem } from '../languageSupportTypes.js';
import {
  classifyImportSpecifier,
  readDeclaredTypePackages,
  readPackageEntryPoints,
  readScriptEntryPoints,
  readTsconfigAliases,
  relativeImportCandidates,
  relativeSpecifiers,
} from './importClassification.js';
import { tsDynamicImports } from './dynamicImports.js';
import { tsReExports } from './reExports.js';

/** The module system the TypeScript adapter declares. */
export const TS_MODULE_SYSTEM: ModuleSystem = {
  classify: (specifier, sourceFile, context) => classifyImportSpecifier(specifier, sourceFile, context.corpusFiles, {
    virtualModules: context.virtualModules,
    aliasPatterns: context.pathAliases?.pathPatterns ?? [],
    pathMappings: context.pathAliases?.paths ?? {},
    baseUrl: context.pathAliases?.baseUrl,
    projectRoot: context.projectRoot,
  }),
  relativeImportCandidates: (text, file) => relativeSpecifiers(text).flatMap((specifier) => relativeImportCandidates(specifier, file)),
  dynamicLoads: (adapter, ast, source) => tsDynamicImports(adapter, ast, source),
  reExports: (adapter, ast, source) => tsReExports(adapter, ast, source),
  readEnvironment: (projectRoot) => ({ pathAliases: readTsconfigAliases(projectRoot), declaredTypePackages: readDeclaredTypePackages(projectRoot) }),
};

/**
 * The entry points package.json declares (facade-expanded) and the script files it runs.
 * @param projectRoot - The project root.
 * @param corpusFiles - Every file of the tree (absolute).
 * @returns The entry files; no manifest is read only to find them.
 */
export function tsEntryPoints(projectRoot: string, corpusFiles: readonly string[]): { loaded: string[]; manifests: string[] } {
  return { loaded: [...readPackageEntryPoints(projectRoot).entryPaths, ...readScriptEntryPoints(projectRoot, corpusFiles)], manifests: [] };
}
