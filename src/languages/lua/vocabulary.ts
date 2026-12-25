/**
 * Lua's vocabulary: what the shared readers ask of a Lua file (see
 * ../vocabulary.ts). Lua supplies only one fact through a shared reader
 * (file-imports, ./facts.ts); its other facts have readers of their own.
 */
import type { LanguageVocabulary } from '../vocabulary.js';
import { luaFileImports } from './fileImports.js';
import { luaFunctionRows } from './luaFunctionRows.js';
import { unresolvedCodeResolution } from '../provenance/handleIdentification.js';

/** What the shared readers ask of a Lua file. */
export const LUA_VOCABULARY: LanguageVocabulary = {
  fileImports: luaFileImports,
  // Lua's functions are read by its own row reader, not the shared function index.
  ownFunctionRows: luaFunctionRows,
  // Lua is code but has no receiver resolution yet: every root abstains.
  resolution: unresolvedCodeResolution('lua'),
};
