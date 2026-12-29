/**
 * Plain facts about a file's import statements and loop-call sites, as each language's reader projects them.
 */

/**
 * One import statement, the serializable projection of the adapter's
 * `ImportInfo` (types.ts) — `source` plus the 1-based start position. The
 * `duplicate-import` rule groups by `(file, source)`: the legacy
 * `checkDuplicateImports` ran per AST, so two files importing the same module
 * once are NOT duplicates — only repeats within one file are. `specifiers` is
 * not projected (no rule reads it; `conventions/import-form` reads source
 * text via `parseFileImports`).
 *
 * `alias` is the Go local import name (`import f "os"` → `f`, `import . "x"` →
 * `.`, `import _ "embed"` → `_`), `null`/absent for an unnamed import. The
 * Go `import-style` rule reads `alias === '.'` (dot-import detection); the
 * TypeScript producers leave it absent (TS has no Go-style local name — its
 * import shape is `import-form`'s concern).
 */
export type ImportFact = {
  file: string;
  source: string;
  line: number;
  column: number;
  alias?: string | null;
  /**
   * True for a TypeScript `import type …` statement. A type-only import is a
   * separate declaration kind (erases at compile time, no runtime binding), so
   * `duplicate-import` groups on this and never counts a type-only import as a
   * duplicate of a value import of the same module.
   */
  isTypeOnly?: boolean;
  /** A TypeScript `import x = require('m')`: its own declaration kind (see `ImportInfo`). */
  isImportEquals?: true;
  /**
   * What the statement binds, as written: the default name (`React`), the
   * namespace (`* as path`), and the named imports (`useId`, `a as b`). Read by
   * `duplicate-import` to show the merged statement. Absent for Go.
   */
  bindings?: { default: string | null; namespace: string | null; named: string[] };
};

/** One call a loop makes once per item of some data (Go; see languages/go/loopCalls.ts). */
export type LoopCallFact = {
  file: string;
  /** 1-based position of the callee. */
  line: number;
  column: number;
  /** The callee as written, without whitespace: `s.Store.Get`, `load`. */
  call: string;
  /** 1-based line of the innermost loop repeating the call. */
  loopLine: number;
  /** How many loops repeat it. */
  depth: number;
  /** None of the call's arguments can change from pass to pass of that loop
   *  (see `LoopPass.argumentsVary`): it asks the same thing every pass. */
  invariant?: boolean;
};

/**
 * One import statement in a file as the `import-specifiers` fact records it: the module
 * source and each imported specifier. Receiver provenance reads it to trace handles
 * across files.
 */
export type ImportSpecifiersFact = {
  file: string;
  source: string;
  specifiers: ImportSpecifierDetail[];
};

/**
 * One export declaration, the serializable projection of the adapter's
 * `extractExports` (`ExportInfo[]`) that `conventions/export-shape` reads: the
 * exported name plus whether it is a default export. The `location` the adapter
 * returns is dropped — the export-shape finding anchors to the *function*'s
 * `function-index` line, never the export statement's, so position is a key the
 * rule does not read. One element per `export_statement` (the producer walks
 * `extractExports` in source order, matching the legacy `exportsMap` built from
 * the same adapter call).
 */
export type ExportFormFact = {
  file: string;
  name: string;
  isDefault: boolean;
};

/**
 * One file's import specifiers and export declaration, as the `file-imports`
 * producer extracts it (§8 reachability). The serializable projection of the
 * legacy `ClFileInfo` the cross-language visitor emitted alongside its entities:
 * the resolved static import sources, whether the file exposes any symbols
 * (TS/JS `export_statement`; Go capitalized top-level names), and the
 * computed-specifier dynamic imports that cannot become an import edge.
 * `unreferenced-module` reads this fact plus the corpus `reachability` fact.
 */
export type FileImportsFact = {
  file: string;
  /** Resolved static import specifiers (quotes stripped), re-exports included. */
  imports: string[];
  /** True when the file exposes symbols to importers (TS/JS `export`, Go public). */
  hasExports: boolean;
  /** Dynamic `import()`/`require()` with a computed (non-static) specifier. */
  unresolvedDynamicImports: ReadonlyArray<{ line: number; expression: string }>;
  /** The language's runtime starts this file directly, so nothing imports it
   *  and it is an entry point rather than a dead module (Go: `package main`). */
  programEntry?: boolean;
  /** TS/JS only: the static imports and re-exports that survive compilation, the
   *  edges a runtime import cycle runs over. `import type` / all-`type` specifier
   *  lists are left out (erased), as are dynamic `import()` (lazy). `names` are the
   *  imported names, or null when the whole module is taken (default, namespace,
   *  side-effect, `export *`). */
  valueImports?: Array<{ specifier: string; names: string[] | null; line: number; reexport?: boolean }>;
  /** TS/JS only: names this file exports only as types (`export interface`,
   *  `export type X =`, `export type { X } from …`). Together with the re-exports
   *  in `valueImports`, this decides whether an import is of types alone, which
   *  TypeScript erases. */
  typeExports?: string[];
};

/**
 * One import statement's full specifier detail — the serializable projection of
 * the adapter's `extractImports` (`ImportInfo[]`) that the cross-file
 * receiver-provenance fixed point (Spec 70 Item 4, 2a) reads. The existing
 * `imports` fact drops `name`/`isDefault`/`isNamespace` and collapses the
 * specifier list to one row per statement (it serves `duplicate-import`, which
 * only groups by `(file, source)`); this fact keeps every specifier so the fixed
 * point can resolve which local binding is a namespace/default/named import of a
 * DB-provenanced re-export. `location` is dropped — the fixed point keys by
 * `source` + specifier, never position.
 */
export type ImportSpecifierDetail = {
  name: string;
  alias?: string;
  isDefault: boolean;
  isNamespace: boolean;
};

/**
 * One import statement's *form*, the serializable projection of
 * `parseFileImports` (conventionMiner.ts) that `conventions/import-form` reads:
 * the module source plus the classified import shape (`default` / `named` /
 * `namespace` / `side-effect` / `require`) and the 1-based line the finding
 * anchors to. This is deliberately NOT derivable from the AST `imports` fact —
 * `conventions/import-form`'s legacy detector ran the regex `parseFileImports`
 * over raw source text (which classifies forms like `default`-plus-`named` and
 * `require` destructuring the AST extractor does not), so the producer re-runs
 * that same regex over `file.source` to stay byte-identical. `localNames` is
 * dropped: the legacy finding carried it only in `details`, which the unified
 * `Finding` shape has no field for.
 */
export type ImportFormFact = {
  file: string;
  source: string;
  form: 'default' | 'named' | 'namespace' | 'side-effect' | 'require';
  line: number;
};

/**
 * One exported symbol, the serializable projection of `collectExports`
 * (receiverResolution.ts) that the cross-file receiver-provenance fixed point
 * (Spec 70 Item 4, 2a) reads. Unlike `export-form` — which drops re-export
 * `source` and the star re-export (`export * from '…'`), and emits only the
 * first name of a multi-name clause — this fact keeps the *complete* export set
 * the fixed point resolves against: `name` (including `'*'`), the re-export
 * `source` when present, and `isDefault`. It calls the exact `collectExports`
 * the legacy `resolveCorpusReceivers` used, so the export set is byte-identical
 * by construction, not re-implemented.
 */

/**
 * One exported name of a file, with its re-export source, default flag, renamed name and
 * wrapped bindings. Cross-file receiver provenance and guard-surface resolution resolve
 * imports against it.
 */
export type ExportSymbolFact = {
  file: string;
  name: string;
  /** The re-export source (`export … from '…'`); absent for a local export. */
  source?: string;
  isDefault: boolean;
  // `name` of a default export is its binding: an identifier or a named function or class
  // expression; `*default*` (core/exportNames' ANONYMOUS_DEFAULT) for any other expression.
  /** The name importers use when the clause renames it (`{ Button as LegacyButton }` →
   *  LegacyButton, `{ default as Button }` → Button); absent when it is `name`. */
  exported?: string;
  /** For a default export that is a wrapping call, the bindings it may wrap, nearest first
   *  (`memo(Button)` → Button; `connect(map)(Panel)` → Panel, map; `styled(Button)(styles)` →
   *  styles, Button; an anonymous function → `*default*`): a renderer takes the first that is a
   *  component. Only a renderer reads it; `name` stays `*default*`. */
  wraps?: string[];
  /** For a function the file declares and exports under its own name: the
   *  argument positions it throws for unless they are identifier text
   *  (`validatedPositions`). A SQL site in another file that passes a value
   *  through it before use is settled by this. Absent when there are none. */
  validates?: number[];
};

/** One module specifier a file imports, as a language reader reads it. */
export interface PackageImport {
  specifier: string;
  line: number;
  column: number;
  /** A TypeScript `import type` / `export type … from`, satisfied by `@types/x`. */
  typeOnly: boolean;
}
