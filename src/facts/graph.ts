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

/** A directory that declares a module path its files are imported by (Go: a
 *  `go.mod` and its `module` directive). */
export type ModuleRoot = {
  /** Absolute directory holding the manifest. */
  dir: string;
  /** The module path it declares, e.g. `github.com/owncast/owncast`. */
  path: string;
};
