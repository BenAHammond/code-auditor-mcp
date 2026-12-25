/**
 * What each source language supplies to the phase's cross-file steps, in one
 * place. A step asks `supportFor(language)` (or `supportForFile`) for the
 * concern it needs and names no language itself; adding a language means
 * adding its entry here, built from its own readers and resolvers.
 *
 * Each concern is a small interface. A language not listed takes the
 * TypeScript entry, as every non-Go, non-Lua file did before the concerns were
 * named.
 */

import type { SpecifierResolution, HeritageFieldResolver } from '../core/provenance/rootClassification.js';
import { resolveSpecifier, makeHeritageResolver } from '../languages/typescript/specifierResolution.js';
import { formatFor } from './formats.js';
import type { AstFile, FactShapes, FloatingCallFact } from './types.js';
import { extractFunctionIndex, extractTestFileRoot } from '../languages/readers/functionIndex.js';
import type { CallResolver, DependencyJudgement, DeprecationNotes, GuardSurface, ImportAliases } from '../languages/languageSupportTypes.js';
import { isPackageSpecifier } from '../languages/typescript/moduleSpecifier.js';
import { tsGuardSurface } from '../languages/typescript/importedGuards.js';
import { fillGoPackageNames } from '../languages/go/goSqlSafety.js';
import { TsDependencyJudge } from '../languages/typescript/dependencyJudge.js';
import { GoDependencyJudge } from '../languages/go/dependencyJudge.js';
import { TsDeprecationNotes } from '../languages/typescript/deprecationNotes.js';
import { GoDeprecationNotes } from '../languages/go/deprecationNotes.js';
import path from 'node:path';
import { TS_MODULE_SYSTEM } from '../languages/typescript/moduleSystem.js';
import { resolveLuaRequire, resolveLuaModuleEdges } from '../languages/lua/luaModules.js';
import { readGoModules, resolveGoImport } from '../languages/go/goModules.js';
import { buildGoCallResolver } from '../languages/go/callResolution.js';
import { buildTsCallResolver } from '../languages/typescript/callResolution.js';
import { PACKAGE_SCOPED_MODEL } from '../languages/go/receiverModel.js';
import { FILE_SCOPED_MODEL } from '../languages/typescript/receiverModel.js';
import type { ReceiverModel } from '../languages/provenance/receiverModel.js';
import { DEFAULT_LANGUAGE_POLICY, type LanguagePolicy } from '../languages/policies.js';
import type { LanguageIdioms } from '../languages/idioms.js';
import { TYPESCRIPT_IDIOMS } from '../languages/typescript/idioms.js';
import { GO_IDIOMS } from '../languages/go/idioms.js';
import { LUA_IDIOMS } from '../languages/lua/idioms.js';
import { GO_POLICY } from '../languages/go/policy.js';
import { LUA_POLICY } from '../languages/lua/policy.js';
import type { ReachabilityOptions } from './reachability.js';
import type { FunctionIndexFact } from '../facts/functionIndex.js';
import type { GoPackageBindingFact } from '../facts/packageBindings.js';
import type { ImportSpecifiersFact, ExportSymbolFact } from '../facts/imports.js';
import type { ModuleLinkFact } from '../facts/graph.js';
import { asyncFloatingCalls } from '../languages/typescript/floatingPromises.js';

/** One entity of the run's cross-language-entities fact. */
type CrossLanguageEntity = FactShapes['cross-language-entities'][number];

/** Resolves one language's import specifiers to the run's files. */
export interface ModuleResolver {
  /**
   * @param dep - The specifier as written.
   * @param sourceFile - The importing file.
   * @returns The run's files it names (none when it leaves the run).
   */
  resolve(dep: string, sourceFile: string): string[];
}

/** The facts a call resolver is built from. */
export interface CallResolutionInputs {
  readonly functions: readonly FunctionIndexFact[];
  readonly packageBindings: readonly GoPackageBindingFact[];
  readonly importSpecifiers: readonly ImportSpecifiersFact[];
  readonly exportSymbols: readonly ExportSymbolFact[];
  readonly projectRoot: string;
}

/** One language's implementations of the phase's per-language concerns. */
export interface LanguageSupport {
  /** The language id. */
  readonly language: string;
  /** The language's remedy wording and conventions (languages/idioms.ts). */
  readonly idioms?: LanguageIdioms;
  /** Where the language is judged differently on purpose; absent → DEFAULT_LANGUAGE_POLICY. */
  readonly policy?: LanguagePolicy;
  /** Builds the language's module resolver for one reachability run. */
  modules(options: ReachabilityOptions): ModuleResolver;
  /** Builds the language's call resolver: a call name in a function → the functions it may reach. */
  calls(inputs: CallResolutionInputs): CallResolver;
  /** A fresh reader of the deprecation notes the language's imported calls resolve to. */
  deprecations(): DeprecationNotes;
  /** A fresh judge of the language's package imports against their manifests. */
  dependencies(): DependencyJudgement;
  /** A method is reached by its name alone (Go), not only through `this` from its own class (TypeScript). */
  readonly methodsReachableByName: boolean;
  /** Whether an import specifier names a package rather than a project file. */
  isPackageSpecifier(specifier: string): boolean;
  /** A SQL template with each package-constant mark replaced by that constant's
   *  text (Go: names a sibling file declares); unchanged where the language has none. */
  fillPackageConstants(template: string, constantSql: ReadonlyMap<string, string>): string;
  /** Builds the run's surface of validators imported from other modules, or
   *  none when the language's SQL sites are never settled that way. */
  guardSurface?(exportFacts: readonly ExportSymbolFact[], projectRoot: string, scoped: boolean): GuardSurface;
  /** The floating calls that return a promise, read from each callee's
   *  declaring module; absent for a language with no floating-call facts. */
  promiseReturning?(calls: readonly FloatingCallFact[], projectRoot: string): FloatingCallFact[];
  /** Module → module links resolved from the language's own load forms
   *  (Lua: `require` and addon-namespace uses); absent when its imports are
   *  resolved as module specifiers instead. */
  moduleLinks?(entities: readonly CrossLanguageEntity[], projectRoot: string): ModuleLinkFact[];
  /** How the language's test files are read for the test-function index. */
  readonly testFiles: {
    /** A test file in the run is already in the run's function index (so it is not read again). */
    readonly indexedInRun: boolean;
    /** The functions a parsed test file contributes. */
    read(file: AstFile): FunctionIndexFact[];
  };
  /** The module paths the language's files in `files` belong to (Go: their go.mod modules); none for a language without modules. */
  modulePaths(projectRoot: string, files: ReadonlySet<string>): string[];
  /** The scope whose files share bindings, so a name bound in one is in reach
   *  in all (Go: the package directory); null when a file's bindings are its own. */
  bindingScope(file: string): string | null;
  /** Where an import specifier of a file-scoped receiver resolves: an in-repo
   *  file, a vendor declaration, or unresolved; absent → the language's
   *  receivers resolve by package instead. */
  resolveImport?(specifier: string, importer: string, files: ReadonlySet<string>, projectRoot: string | undefined, aliases: ImportAliases | undefined): SpecifierResolution;
  /** The run's reader of class fields a receiver inherits from a declaration
   *  outside the repository; absent or null when the language has none. */
  heritageFields?(projectRoot: string | undefined, declaredPackages: ReadonlySet<string> | undefined): HeritageFieldResolver | null;
}

const TYPESCRIPT: LanguageSupport = {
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
  fillPackageConstants: (template) => template,
  guardSurface: (exportFacts, projectRoot, scoped) => tsGuardSurface(exportFacts, projectRoot, scoped),
  promiseReturning: (calls, projectRoot) => asyncFloatingCalls(calls, projectRoot),
  testFiles: { indexedInRun: false, read: (file) => extractTestFileRoot(file) },
  modulePaths: () => [],
  bindingScope: () => null,
};

const GO: LanguageSupport = {
  language: 'go',
  idioms: GO_IDIOMS,
  policy: GO_POLICY,
  modules: (options) => {
    // A package is a directory: an import names every file of one.
    const filesByDir = new Map<string, string[]>();
    for (const f of options.corpusFiles) {
      if (supportForFile(f) !== GO) continue;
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

const LUA: LanguageSupport = {
  ...TYPESCRIPT,
  language: 'lua',
  idioms: LUA_IDIOMS,
  policy: LUA_POLICY,
  moduleLinks: (entities, projectRoot) => resolveLuaModuleEdges(
    entities.flatMap((e) => (e.metadata?.luaModule ? [{ file: e.file, ...e.metadata.luaModule }] : [])),
    projectRoot,
  ),
  modules: (options) => ({
    resolve(dep, sourceFile) {
      const target = resolveLuaRequire(dep, sourceFile, options.corpusFiles, options.projectRoot);
      return target ? [target] : [];
    },
  }),
};

/** The languages with their own entry. */
const TOY: LanguageSupport = { ...TYPESCRIPT, language: 'toy', idioms: undefined };

const LANGUAGE_SUPPORT: Readonly<Record<string, LanguageSupport>> = { typescript: TYPESCRIPT, go: GO, lua: LUA, toy: TOY };

/** Language ids read by another language's entry: JavaScript by the TypeScript support. */
const LANGUAGE_ALIASES: Readonly<Record<string, string>> = { javascript: 'typescript' };

/**
 * A language's idioms, by language id.
 *
 * @param language - The language id (`getLanguageFromPath`).
 * @returns Its idioms, or undefined for a language that registers none.
 */
export function idiomsForLanguage(language: string): LanguageIdioms | undefined {
  return LANGUAGE_SUPPORT[LANGUAGE_ALIASES[language] ?? language]?.idioms;
}

/**
 * A language's judging policy, by language id.
 *
 * @param language - The language id (an adapter name or a format).
 * @returns Its policy, or DEFAULT_LANGUAGE_POLICY for a language that states none.
 */
export function policyForLanguage(language: string): LanguagePolicy {
  return LANGUAGE_SUPPORT[LANGUAGE_ALIASES[language] ?? language]?.policy ?? DEFAULT_LANGUAGE_POLICY;
}

/**
 * Whether a language resolves database receivers through package-wide bindings.
 *
 * @param language - The language id.
 * @returns True for the package-scoped receiver model.
 */
export function resolvesReceiversByPackage(language: string): boolean {
  return policyForLanguage(language).receiverModel === 'package-scoped';
}

/**
 * A language's support.
 *
 * @param language - The language id (a fact's `language`).
 * @returns Its entry, or the TypeScript entry for a language without one.
 */
export function supportFor(language: string): LanguageSupport {
  return LANGUAGE_SUPPORT[language] ?? TYPESCRIPT;
}

/**
 * The support for a file's language: the entry keyed by the file's format
 * (`formatFor`, the one extension table).
 *
 * @param file - The file path.
 * @returns Its format's entry; the TypeScript entry for a format with none of
 *   its own (tsx, javascript, and non-code formats).
 */
export function supportForFile(file: string): LanguageSupport {
  return LANGUAGE_SUPPORT[formatFor(file)] ?? TYPESCRIPT;
}

/**
 * A call resolver for a whole run: each caller's language resolves its calls,
 * over the functions of the languages that share its resolver. Each language's
 * resolver is built on first use.
 *
 * @param inputs - The run's function index, bindings, imports and exports.
 * @returns The resolver.
 */
export function callResolverFor(inputs: CallResolutionInputs): CallResolver {
  const built = new Map<LanguageSupport['calls'], CallResolver>();
  return (call, caller) => {
    const build = supportFor(caller.language).calls;
    let resolver = built.get(build);
    if (!resolver) {
      const own = inputs.functions.filter((f) => supportFor(f.language).calls === build);
      built.set(build, (resolver = build({ ...inputs, functions: own })));
    }
    return resolver(call, caller);
  };
}

/**
 * Per-language objects built once and reused, keyed by language id.
 *
 * @param build - Builds one language's object from its support.
 * @returns A function giving the object for a language id.
 */
export function perLanguageId<T>(build: (support: LanguageSupport) => T): (language: string) => T {
  const built = new Map<LanguageSupport, T>();
  return (language) => {
    const support = supportFor(language);
    let value = built.get(support);
    if (value === undefined) {
      value = build(support);
      built.set(support, value);
    }
    return value;
  };
}

/**
 * Per-language objects built once per run and reused, keyed by language.
 *
 * @param build - Builds one language's object from its support.
 * @returns A function giving the object for a file's language.
 */
export function perLanguage<T>(build: (support: LanguageSupport) => T): (file: string) => T {
  const built = new Map<LanguageSupport, T>();
  return (file) => {
    const support = supportForFile(file);
    let value = built.get(support);
    if (value === undefined) {
      value = build(support);
      built.set(support, value);
    }
    return value;
  };
}

/** The two receiver models, by the resolution a language's policy names. */
const RECEIVER_MODELS: Readonly<Record<LanguagePolicy['receiverModel'], ReceiverModel>> = {
  'package-scoped': PACKAGE_SCOPED_MODEL,
  'file-scoped': FILE_SCOPED_MODEL,
};

/**
 * A format's receiver model, as its language policy names it (a format with no
 * policy of its own resolves the file-scoped way).
 *
 * @param format - The format of the file holding the query site.
 * @returns The model that resolves its receivers.
 */
export function receiverModelFor(format: string): ReceiverModel {
  return RECEIVER_MODELS[policyForLanguage(format).receiverModel];
}

/**
 * Hand each language's hook the items of its own files, once per distinct
 * implementation (TypeScript, TSX and JavaScript share one), and collect what
 * the hooks return, in the order the items came.
 *
 * @param items - The run's items, each naming its file.
 * @param pick - The language's implementation of the hook, if any.
 * @param run - Calls one implementation with its items.
 * @returns Each implementation's output, concatenated.
 */
function byLanguageHook<T extends { readonly file: string }, F, R>(
  items: readonly T[],
  pick: (support: LanguageSupport) => F | undefined,
  run: (implementation: F, group: readonly T[]) => R[],
): R[] {
  const groups = new Map<F, T[]>();
  for (const item of items) {
    const implementation = pick(supportForFile(item.file));
    if (!implementation) continue;
    const group = groups.get(implementation);
    if (group) group.push(item);
    else groups.set(implementation, [item]);
  }
  return [...groups].flatMap(([implementation, group]) => run(implementation, group));
}

/**
 * The run's floating calls that return a promise, each judged by its file's language.
 *
 * @param calls - The run's floating-calls fact.
 * @param projectRoot - The audited root.
 * @returns The calls whose callee returns a promise.
 */
export function promiseReturningCalls(calls: readonly FloatingCallFact[], projectRoot: string): FloatingCallFact[] {
  return byLanguageHook(calls, (s) => s.promiseReturning, (promiseReturning, group) => promiseReturning(group, projectRoot));
}

/**
 * The run's module → module links, each language resolving its own load forms.
 *
 * @param entities - The run's cross-language-entities fact.
 * @param projectRoot - The audited root.
 * @returns The links.
 */
export function languageModuleLinks(entities: readonly CrossLanguageEntity[], projectRoot: string): ModuleLinkFact[] {
  return byLanguageHook(entities, (s) => s.moduleLinks, (moduleLinks, group) => moduleLinks(group, projectRoot));
}

/**
 * The run's imported-validator surface: each file's SQL tokens are settled by
 * its own language's surface, built once on first use; a language with none
 * settles nothing.
 *
 * @param exportFacts - The run's export-symbols facts.
 * @param projectRoot - The audited root.
 * @param scoped - True for a scoped run (files outside it still resolve).
 * @returns The surface.
 */
export function importedGuardSurface(exportFacts: readonly ExportSymbolFact[], projectRoot: string, scoped: boolean): GuardSurface {
  const surfaceFor = perLanguage((support) => support.guardSurface?.(exportFacts, projectRoot, scoped) ?? null);
  return { settles: (file, names) => surfaceFor(file)?.settles(file, names) ?? false };
}
