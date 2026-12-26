/**
 * Multi-language support exports
 */

export * from './types.js';
export * from './LanguageRegistry.js';
export * from './UniversalAnalyzer.js';
export * from './typescript/TreeSitterTypeScriptAdapter.js';
export * from './go/GoAdapter.js';
export * from './lua/LuaAdapter.js';
export * from './tree-sitter/TreeSitterCssAdapter.js';
export * from './json/JsonAdapter.js';

// Parser initialization for entry points
export { initParsers, isInitialized } from './tree-sitter/parser.js';

// The TypeScript helper API the npm package publishes. src/index.ts re-exports
// these by name from here, so the library entry reaches a language only
// through this registry. Where both modules define a name (getImports,
// calculateComplexity) the astUtils one is published, as before.
export { parseTypeScriptFile, isNodeExported, getNodeName, getLineAndColumn, getNodeText, findNodesByKind } from './typescript/publicApi.js';
export { getImports, getExports, findFunctions, findClasses, calculateComplexity, getASTNode } from './typescript/astUtils.js';

import { LanguageRegistry } from './LanguageRegistry.js';
import { TreeSitterTypeScriptAdapter } from './typescript/TreeSitterTypeScriptAdapter.js';
import { TreeSitterGoAdapter } from './go/GoAdapter.js';
import { TreeSitterLuaAdapter } from './lua/LuaAdapter.js';
import { TreeSitterCssAdapter } from './tree-sitter/TreeSitterCssAdapter.js';
import { JsonAdapter } from './json/JsonAdapter.js';
import type { LanguageSupport } from './languageSupportTypes.js';
import type { ReceiverModel } from './provenance/receiverModel.js';
import type { LanguagePolicy } from './policies.js';
import { TYPESCRIPT_SUPPORT } from './typescript/support.js';
import { GO_SUPPORT } from './go/support.js';
import { LUA_SUPPORT } from './lua/support.js';
import { PACKAGE_SCOPED_MODEL } from './go/receiverModel.js';
import { FILE_SCOPED_MODEL } from './typescript/receiverModel.js';
import { TYPESCRIPT_FACTS } from './typescript/facts.js';
import { GO_FACTS } from './go/facts.js';
import { LUA_FACTS } from './lua/facts.js';
import { CSS_FACTS } from './css/facts.js';
import { JSON_FACTS } from './json/facts.js';
export { SQL_READER } from './sql/reader.js';
// The stylesheet classes a set of declarations defines: the index migration
// that backfills style_defined_classes reads it here, not from css/.
export { harvestDefinedClasses } from './css/definedClasses.js';
export type { SqlReader, TypedRelation } from './sqlReaderTypes.js';

/**
 * Each source language's LanguageSupport, keyed by language id: the one list
 * the phase's per-language concerns are picked from (`phase/languageSupport.ts`).
 * Adding a language means adding its entry here, next to its adapter.
 */
export const LANGUAGE_SUPPORTS: Readonly<Record<string, LanguageSupport>> = {
  [TYPESCRIPT_SUPPORT.language]: TYPESCRIPT_SUPPORT,
  [GO_SUPPORT.language]: GO_SUPPORT,
  [LUA_SUPPORT.language]: LUA_SUPPORT,
};

/** The entry for a language or format with none of its own (tsx, JavaScript, non-code formats). */
export const DEFAULT_LANGUAGE_SUPPORT: LanguageSupport = TYPESCRIPT_SUPPORT;

/** Language ids read by another language's entry: JavaScript by the TypeScript support. */
export const LANGUAGE_SUPPORT_ALIASES: Readonly<Record<string, string>> = { javascript: TYPESCRIPT_SUPPORT.language };

/** The receiver models, by the resolution a language's policy names. */
export const RECEIVER_MODELS: Readonly<Record<LanguagePolicy['receiverModel'], ReceiverModel>> = {
  'package-scoped': PACKAGE_SCOPED_MODEL,
  'file-scoped': FILE_SCOPED_MODEL,
};

/** Each grammar-parsed language's and format's fact declaration, in
 *  registration order (`phase/producers.ts` adds the text formats). */
export const LANGUAGE_FACT_SUPPLIERS = [TYPESCRIPT_FACTS, GO_FACTS, LUA_FACTS, CSS_FACTS, JSON_FACTS] as const;

/**
 * Initialize the language system with default adapters.
 * Synchronous — registers adapters only. Entry points MUST also call
 * initParsers() before any adapter.parse() calls.
 */
export function initializeLanguages(): void {
  const registry = LanguageRegistry.getInstance();

  // Register tree-sitter based language adapters
  registry.registerAdapter(new TreeSitterTypeScriptAdapter());
  registry.registerAdapter(new TreeSitterGoAdapter());
  registry.registerAdapter(new TreeSitterLuaAdapter());
  registry.registerAdapter(new TreeSitterCssAdapter());
  // JSON is a format (Spec 68 Amendment 1): a position-preserving parser, not
  // tree-sitter — no JSON WASM grammar ships in this repository.
  registry.registerAdapter(new JsonAdapter());
}
