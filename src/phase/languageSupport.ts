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

import path from 'node:path';
import { classifyImportSpecifier } from '../graph/importClassification.js';
import { resolveLuaRequire } from '../languages/lua/luaModules.js';
import { readGoModules, resolveGoImport } from '../languages/go/goModules.js';
import { buildGoCallResolver } from './goCallResolution.js';
import { buildTsCallResolver } from './tsCallResolution.js';
import type { ReachabilityOptions } from './reachability.js';
import type { CallResolver } from './types.js';
import type { FunctionIndexFact } from '../facts/functionIndex.js';
import type { GoPackageBindingFact } from '../facts/packageBindings.js';
import type { ImportSpecifiersFact, ExportSymbolFact } from '../facts/imports.js';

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
  /** Builds the language's module resolver for one reachability run. */
  modules(options: ReachabilityOptions): ModuleResolver;
  /** Builds the language's call resolver: a call name in a function → the functions it may reach. */
  calls(inputs: CallResolutionInputs): CallResolver;
}

const TYPESCRIPT: LanguageSupport = {
  language: 'typescript',
  modules: (options) => ({
    resolve(dep, sourceFile) {
      const { classification, resolvedPath } = classifyImportSpecifier(dep, sourceFile, options.corpusFiles, {
        virtualModules: options.virtualModules,
        aliasPatterns: options.tsconfigAliases?.pathPatterns ?? [],
        pathMappings: options.tsconfigAliases?.paths ?? {},
        baseUrl: options.tsconfigAliases?.baseUrl,
        projectRoot: options.projectRoot,
      });
      return classification === 'internal-resolved' && resolvedPath ? [resolvedPath] : [];
    },
  }),
  calls: (inputs) => buildTsCallResolver(inputs.functions, inputs.importSpecifiers, inputs.exportSymbols, inputs.projectRoot),
};

const GO: LanguageSupport = {
  language: 'go',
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
    const modules = filesByDir.size === 0 ? [] : options.goModules ?? readGoModules(options.projectRoot, options.corpusFiles);
    return { resolve: (dep, sourceFile) => resolveGoImport(dep, modules, filesByDir, sourceFile) };
  },
  calls: (inputs) => buildGoCallResolver(
    inputs.functions,
    inputs.packageBindings,
    readGoModules(inputs.projectRoot, inputs.packageBindings.map((b) => b.file)),
  ),
};

const LUA: LanguageSupport = {
  ...TYPESCRIPT,
  language: 'lua',
  modules: (options) => ({
    resolve(dep, sourceFile) {
      const target = resolveLuaRequire(dep, sourceFile, options.corpusFiles, options.projectRoot);
      return target ? [target] : [];
    },
  }),
};

/** The languages with their own entry. */
const LANGUAGE_SUPPORT: Readonly<Record<string, LanguageSupport>> = { typescript: TYPESCRIPT, go: GO, lua: LUA };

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
 * The support for a file's language, from its extension.
 *
 * @param file - The file path.
 * @returns Its language's entry (`.go` → Go, `.lua` in any case → Lua,
 *   anything else → TypeScript).
 */
export function supportForFile(file: string): LanguageSupport {
  if (file.endsWith('.go')) return GO;
  if (file.toLowerCase().endsWith('.lua')) return LUA;
  return TYPESCRIPT;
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
