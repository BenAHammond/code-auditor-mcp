/**
 * Lua's vocabulary: what the shared readers ask of a Lua file (see
 * ../vocabulary.ts). Lua supplies only one fact through a shared reader
 * (file-imports, ./facts.ts); its other facts have readers of their own.
 */
import type { LanguageVocabulary } from '../vocabulary.js';
import { luaFileImports } from './fileImports.js';

/** What the shared readers ask of a Lua file. */
export const LUA_VOCABULARY: LanguageVocabulary = {
  fileImports: luaFileImports,
};
