/**
 * Dependency-graph facts: module-to-module links a language resolves from its
 * own import forms (a Lua `require` or addon-namespace use), as file → file
 * pairs. Plain, serializable data (see specs/layered-facts.md).
 */

/** One resolved module link: the file at `from` loads the module at `to`. */
export type ModuleLinkFact = {
  from: string;
  to: string;
};
