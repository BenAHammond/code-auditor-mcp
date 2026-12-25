/** Trial-only: the facts `.toy` supplies (Lua's file-symbols reader). */
import type { LanguageFacts } from '../languageFacts.js';
import { LUA_SYNTAX_COUNTS as C } from '../lua/syntaxCounts.js';
import { readLuaFileSymbols } from '../lua/fileSymbols.js';

/** The fact kinds `.toy` supplies. */
export const TOY_FACTS = {
  formats: ['toy'],
  supplies: { 'file-symbols': { read: readLuaFileSymbols, count: C.functions } },
} as const satisfies LanguageFacts;
