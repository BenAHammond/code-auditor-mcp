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

import type { AST, LanguageAdapter } from '../types.js';
import type { FileImportsFact } from '../../facts/imports.js';
import { vocabularyOf } from '../vocabulary.js';



/**
 * Extract one file's `file-imports` fact through its language's reader.
 *
 * @param ast - The parsed file's AST to walk for imports and export presence.
 * @param filePath - The file's path (recorded on the fact).
 * @param sourceCode - The file's source text.
 * @param adapter - The file's language adapter, whose vocabulary reads the imports.
 * @returns The file's imports, export presence, and unresolved dynamic imports.
 */
export function extractFileImports(
  ast: AST,
  filePath: string,
  sourceCode: string,
  adapter: LanguageAdapter,
): FileImportsFact {
  return vocabularyOf(adapter, 'fileImports')(ast, filePath, sourceCode);
}
