/**
 * The fact kinds Lua supplies (see ../languageFacts.ts). An empty entry takes
 * the kind's shared reader and default oracle.
 */
import type { LanguageFacts } from '../languageFacts.js';
import { LUA_SYNTAX_COUNTS as C } from './syntaxCounts.js';
import { readLuaFileSymbols } from './fileSymbols.js';
import { extractLuaStringLiterals, extractLuaCodeFacts } from './duplication.js';
import { extractLuaModuleEntities } from './moduleEntities.js';
import { extractLuaSqlCalls } from './sqlCalls.js';

/** The fact kinds Lua supplies, assembled into the producer table by src/phase/producers.ts. */
export const LUA_FACTS = {
  formats: ['lua'],
  supplies: {
    'file-symbols': { read: readLuaFileSymbols, count: C.functions },
    'string-literals': { read: extractLuaStringLiterals },
    // One `module` entity per file (its namespace and require links), read
    // only by circular-dependency / break-cycles.
    'cross-language-entities': {
      read: extractLuaModuleEntities,
      none: 'emits exactly one fragment per file (null-or-value); there is no partial-extraction failure mode to guard, so a count of 1 against 1 is the empty oracle',
    },
    // Read only by the Lua arm of `dry/duplicate`.
    'code-block': { read: extractLuaCodeFacts, count: C.codeBlocks },
    'file-imports': { count: C.requires },
    // A query call is kept only when its SQL argument reads as SQL.
    'lua-sql-calls': {
      read: extractLuaSqlCalls,
      none: 'a :query/:execute call is kept only when its argument reads as SQL, which no independent count states',
    },
  },
} as const satisfies LanguageFacts;
