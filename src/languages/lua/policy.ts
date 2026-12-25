/** Where Lua is judged differently on purpose (see languages/policies.ts). */

import type { LanguagePolicy } from '../policies.js';

/** A Lua addon shares one namespace across its files, so its duplicates are grouped across files. */
export const LUA_POLICY: LanguagePolicy = { duplicateScope: 'corpus', receiverModel: 'file-scoped' };
