/**
 * Spec 68 §8 — the `file-imports` producer.
 *
 * Re-homes `clCollectFileInfo` / `clDynamicImport` (pipelineAdapters.ts) — the
 * per-file import/export half of the cross-language visitor that the legacy
 * dependency-graph reducer folded into `unreferenced-module`. The entity half
 * stayed with the `cross-language-entities` producer; this fact carries the
 * file-level reachability inputs a dead-module check needs:
 *
 *   - `imports` — resolved static import specifiers (TS `import_statement` +
 *     `export ... from` re-exports, Go `import_declaration`, static-string
 *     dynamic `import()`/`require()`) — the forward edges;
 *   - `hasExports` — TS/JS `export_statement`, or Go capitalized top-level
 *     names (the legacy visitor derived this from the extracted entities);
 *   - `unresolvedDynamicImports` — computed-specifier dynamic imports that
 *     cannot become an edge (a coverage diagnostic, not a finding).
 *
 * Lua reads through `readLuaModule` (languages/lua/luaModules.ts): the literal
 * `require("x")` names are the imports, a computed `require(name)` is an
 * unresolved dynamic import, and `hasExports` is whether the chunk exposes
 * anything (a returned module, a namespace write, a global).
 *
 * Re-homed (not imported) so §15 can delete the legacy visitor without the
 * phase model reaching back into it. `walkAST`/`getNodeText`/`getFieldNode`
 * are shared adapterBridge utilities — they survive §15; the walk bodies here
 * are the private helpers that don't.
 */

import type { AST } from '../types.js';
import type { FileImportsFact } from '../../facts/imports.js';
import { goFileImports } from '../go/fileImports.js';
import { luaFileImports } from '../lua/fileImports.js';
import { tsFileImports } from '../typescript/fileImports.js';

/** Reads one language's file-imports fact. */
type FileImportsReader = (ast: AST, filePath: string, sourceCode: string, lang: string) => FileImportsFact;

/** Each language's reader; a language with none of its own is read as TypeScript / JavaScript. */
const READERS: Readonly<Record<string, FileImportsReader>> = {
  go: goFileImports,
  lua: luaFileImports,
};

/**
 * Extract one file's `file-imports` fact. `hasExports` for Go is the
 * capitalized-top-level-name check the legacy visitor derived from the
 * extracted entities (Go has no `export` keyword); the entity extraction is
 * re-used verbatim so the definition of "public" cannot drift from the
 * `cross-language-entities` producer. §6 collapses this to a single parse.
 *
 * @param ast - The parsed file's AST to walk for imports and export presence.
 * @param filePath - The file's path (used for the Go entity extraction and the fact).
 * @param sourceCode - The file's source text (for node text and Go entities).
 * @param lang - The file's language key; picks the language's reader.
 * @returns The file's imports, export presence, and unresolved dynamic imports.
 */
export function extractFileImports(
  ast: AST,
  filePath: string,
  sourceCode: string,
  lang: string,
): FileImportsFact {
  return (READERS[lang] ?? tsFileImports)(ast, filePath, sourceCode, lang);
}
