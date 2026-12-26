/**
 * What Lua supplies to the phase's cross-file steps: `require` resolution and
 * module links from addon namespaces, over the TypeScript defaults for the
 * concerns Lua has no form of its own for.
 */
import type { LanguageSupport } from '../languageSupportTypes.js';
import { TYPESCRIPT_SUPPORT } from '../typescript/support.js';
import { resolveLuaRequire, resolveLuaModuleEdges } from './luaModules.js';
import { LUA_IDIOMS } from './idioms.js';
import { LUA_POLICY } from './policy.js';

/** Lua's support. */
export const LUA_SUPPORT: LanguageSupport = {
  ...TYPESCRIPT_SUPPORT,
  language: 'lua',
  idioms: LUA_IDIOMS,
  policy: LUA_POLICY,
  moduleLinks: (entities, projectRoot) => resolveLuaModuleEdges(
    entities.flatMap((e) => (e.metadata?.luaModule ? [{ file: e.file, ...e.metadata.luaModule }] : [])),
    projectRoot,
  ),
  modules: (options) => ({
    resolve(dep, sourceFile) {
      const target = resolveLuaRequire(dep, sourceFile, options.corpusFiles, options.projectRoot);
      return target ? [target] : [];
    },
  }),
};
