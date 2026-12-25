/**
 * Lua's idioms: the remedy wording and conventions shared rules ask for
 * through the language registry (phase/languageSupport.ts).
 */

import type { LanguageIdioms } from '../idioms.js';

/** Lua idioms. */
export const LUA_IDIOMS: LanguageIdioms = {
  methodOwner: { one: 'table', many: 'tables' },
  bundleParameters: ({ name, count }) => `Pass the ${count} parameters of "${name}" as one table of named fields.`,
  sqlSpliceRemedy: (runs) =>
    `The SQL passed to ${runs} concatenates a value with \`..\`. Bind it through the driver's placeholders, or wrap it in the connector's escape (escape_literal for a value, escape_identifier for a name) instead of quoting it by hand.`,
};
