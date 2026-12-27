/**
 * Plain facts about the entities (functions, classes, modules) a file declares, as each language's reader projects them; the dependency graph reads them.
 */

/**
 * A cross-language entity as a serializable fact — the projection of
 * `CrossLanguageEntity` that strips the non-serializable `Date` timestamps and
 * pins `metadata` to the keys the cross-language analyzers actually read
 * (`callees`, `isMethod`, `isExported`, `fileReferences`, `fields`). §3.2's
 * processor emits exactly this shape via the per-language entity readers
 * (pipelineAdapters.ts), which never sets the `Date` fields.
 */
export type Entity = {
  id: string;
  name: string;
  language: string;
  file: string;
  type: string;
  signature: string;
  parameters: ReadonlyArray<{ name: string; type?: string; optional?: boolean; language: string }>;
  calls: ReadonlyArray<{ sourceId: string; targetId: string; type: string }>;
  calledBy: ReadonlyArray<{ sourceId: string; targetId: string; type: string }>;
  visibility?: string;
  startLine?: number;
  endLine?: number;
  complexity?: number;
  purpose: string;
  context: string;
  searchTokens: string[];
  metadata?: {
    callees?: string[];
    isMethod?: boolean;
    isExported?: boolean;
    isNested?: boolean;
    /** The package (cluster) the entity's file belongs to, by its language's
     *  layout convention; the coupling rules group nodes by it. */
    cluster?: string;
    /** The language's runtime calls this function itself (Go: `main` in
     *  package main, every `init`), so no in-repo caller is expected. */
    runtimeEntry?: boolean;
    /** The source suppresses its language's unused-symbol lint on this
     *  declaration (`eslint-disable-next-line no-unused-vars`, `//nolint:unused`):
     *  the author has recorded that nothing uses it. */
    declaredUnused?: boolean;
    /** A whole-file module node, linked to other modules by `module-links`. */
    isModule?: boolean;
    fileReferences?: string[];
    /** Identifiers the file binds to a whole module (`import * as ns`,
     *  `const ns = require(…)`, Go package names): a member call through one
     *  may resolve to that module's free function; any other may not. */
    namespaceImports?: string[];
    fields?: ReadonlyArray<{ name: string; type?: string; isExported?: boolean; tag?: string }>;
    /** A Lua file's module links (the `lua` producer's one `module` entity per
     *  file; see `languages/lua/moduleEntities.ts`), resolved file → file by the
     *  dependency-graph rules. */
    luaModule?: { publishes: string[]; uses: string[]; requires: string[] };
  };
};
