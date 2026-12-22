/**
 * Plain facts about what each Go file declares at package scope (constants, function results, interfaces), grouped by the reader-supplied scope.
 */

/**
 * One Go file's package-scope declarations, as the `go-package-bindings`
 * producer projects them (Spec 70 Item 4, 2a). The per-file half of
 * `buildGoPackageBindings` (`goResolution.ts`): top-level `function_declaration` /
 * `method_declaration` (name + return type), `type_declaration` → `type_spec`
 * (name), and `var_declaration` → `var_spec` (name + type + value), first-wins
 * deduped by name within the file. The cross-file receiver-provenance fixed
 * point groups these by directory (a Go package is directory-scoped) and merges
 * first-wins to rebuild the package symbol table — the exact
 * `Map<string, GoBinding>` the legacy `resolveCorpusReceivers` fed its Go arm.
 *
 * `bindings` is the serializable projection of `Map<string, GoBinding>` — one
 * `{name, binding}` pair per entry. `GoPackageBindingDetail` and
 * `GoPackageValueDescriptor` are object-literal `type` aliases (not the
 * `GoBinding` / `GoValueDescriptor` `interface`s they project, which do not
 * satisfy §4's `Serializable` index-signature arm); they carry the same fields
 * byte-for-byte so the fixed point rehydrates a `GoBinding` with no translation.
 */
export type GoPackageBindingFact = {
  file: string;
  /** The scope whose files share these declarations (Go: the package directory). */
  scope: string;
  /** The file is compiled only into the scope's tests (Go: `_test.go`): its
   *  writes cannot reach production code, so they do not settle its values. */
  testOnly?: boolean;
  bindings: readonly GoPackageBinding[];
  /** Each top-level function's and method's results, judged for SQL: per
   *  result, null when it can hold a caller-chosen value, else the sibling-file
   *  names it is value-free given (`goDeclarationResults`). */
  results: readonly GoDeclarationResults[];
  /** Each package-level constant holding SQL text: its text, with any name
   *  declared in a sibling file kept as a mark (`goBuiltSqlTemplate`). */
  constantSql: readonly { name: string; text: string }[];
  /** Each top-level function (not method) whose last result is `error`, with
   *  its result count (`goErrorResultFunctions`). */
  errorResults: readonly { name: string; count: number }[];
  /** The file's imports: the name it uses for each package, and its path. */
  imports: readonly { name: string; source: string }[];
  /** Each interface type the file declares. */
  interfaces: readonly GoInterfaceMethods[];
};

/** What one Go interface type requires. */
export type GoInterfaceMethods = {
  name: string;
  methods: readonly string[];
  /** Each listed method's parameter and result counts, by method name. */
  arity?: Readonly<Record<string, import('./functionIndex.js').GoArity>>;
  /** The types it embeds, as written (`Reader`, `io.Closer`). */
  embeds: readonly string[];
};

/** One package-scope binding: the declaration name keyed to its `GoBinding`. */
export type GoPackageBinding = {
  name: string;
  binding: GoPackageBindingDetail;
};

/** One function's (or same-named methods') per-result verdicts. */
export type GoDeclarationResults = {
  name: string;
  results: ReadonlyArray<readonly string[] | null>;
};

/**
 * The serializable projection of `GoBinding` (`goResolution.ts`). `kind` mirrors
 * the full `GoBindingKind` union — package scope only ever produces
 * `function`/`method`/`type`/`variable`/`const`, but keeping the wider union makes the
 * projection assignable from any `GoBinding` with no narrowing.
 */
export type GoPackageBindingDetail = {
  kind: GoPackageBindingKind;
  /** Import source path (kind === 'import'). */
  source?: string;
  /** Type-annotation text (variable / parameter / field). */
  typeText?: string;
  /** Return-type text (function / method) — `(*sql.DB, error)`. */
  returnTypeText?: string;
  /** Initializer / value expression (variable / field), serializable. */
  value?: GoPackageValueDescriptor;
  /** The declaring function's start offset (a parameter or local). */
  scope?: number;
};

/** The `GoBindingKind` union, mirrored so the projection needs no import. */
export type GoPackageBindingKind =
  | 'import'
  | 'variable'
  | 'parameter'
  | 'field'
  | 'function'
  | 'method'
  | 'type'
  | 'const';

/**
 * The serializable projection of `GoValueDescriptor` (`goResolution.ts`) — the
 * node type, its text, and the `function`/`operand`/`type` named children the
 * classifier reads, recursively bounded (depth 4) in the producer.
 */
export type GoPackageValueDescriptor = {
  type: string;
  text: string;
  function?: GoPackageValueDescriptor | null;
  operand?: GoPackageValueDescriptor | null;
  typeNode?: GoPackageValueDescriptor | null;
};
