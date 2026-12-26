/**
 * What each source language supplies to the phase's cross-file steps, in one
 * place. A step asks `supportFor(language)` (or `supportForFile`) for the
 * concern it needs and names no language itself. Each language declares its
 * LanguageSupport in its own folder and `languages/index.ts` lists them; this
 * module only picks an entry. A language not listed takes the default entry.
 */

import { formatFor } from './formats.js';
import type { AstFile, FactShapes, FloatingCallFact } from './types.js';
import type { CallResolver, CallResolutionInputs, GuardSurface, LanguageSupport } from '../languages/languageSupportTypes.js';
import type { LanguageIdioms } from '../languages/idioms.js';
import type { ReceiverModel } from '../languages/provenance/receiverModel.js';
import { LANGUAGE_SUPPORTS, DEFAULT_LANGUAGE_SUPPORT, LANGUAGE_SUPPORT_ALIASES, RECEIVER_MODELS } from '../languages/index.js';
import { DEFAULT_LANGUAGE_POLICY, type LanguagePolicy } from '../languages/policies.js';
import type { ImportSpecifiersFact, ExportSymbolFact } from '../facts/imports.js';
import type { ModuleLinkFact } from '../facts/graph.js';

/** One entity of the run's cross-language-entities fact. */
type CrossLanguageEntity = FactShapes['cross-language-entities'][number];

export type { LanguageSupport, ModuleResolver, CallResolutionInputs, ModuleResolutionOptions } from '../languages/languageSupportTypes.js';

/**
 * A language's idioms, by language id.
 *
 * @param language - The language id (`getLanguageFromPath`).
 * @returns Its idioms, or undefined for a language that registers none.
 */
export function idiomsForLanguage(language: string): LanguageIdioms | undefined {
  return LANGUAGE_SUPPORTS[LANGUAGE_SUPPORT_ALIASES[language] ?? language]?.idioms;
}

/**
 * A language's judging policy, by language id.
 *
 * @param language - The language id (an adapter name or a format).
 * @returns Its policy, or DEFAULT_LANGUAGE_POLICY for a language that states none.
 */
export function policyForLanguage(language: string): LanguagePolicy {
  return LANGUAGE_SUPPORTS[LANGUAGE_SUPPORT_ALIASES[language] ?? language]?.policy ?? DEFAULT_LANGUAGE_POLICY;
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
 * @returns Its entry, or the default entry for a language without one.
 */
export function supportFor(language: string): LanguageSupport {
  return LANGUAGE_SUPPORTS[language] ?? DEFAULT_LANGUAGE_SUPPORT;
}

/**
 * The support for a file's language: the entry keyed by the file's format
 * (`formatFor`, the one extension table).
 *
 * @param file - The file path.
 * @returns Its format's entry; the default entry for a format with none of
 *   its own (tsx, javascript, and non-code formats).
 */
export function supportForFile(file: string): LanguageSupport {
  return LANGUAGE_SUPPORTS[formatFor(file)] ?? DEFAULT_LANGUAGE_SUPPORT;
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
