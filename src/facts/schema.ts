/**
 * Plain facts about schema use: table references and the schema reader's options.
 */

import type { Dialect } from './sql.js';
/**
 * One reference to a database table found in code, with flags for how it was made
 * (transaction handle, ORM object, relation). Schema rules read it to check table usage
 * against the catalog.
 */
export interface TableReference {
  table: string;
  /** The write runs on a transaction handle the enclosing function was
   *  handed (a parameter, or a name destructured from one): the caller owns
   *  its transaction boundary (see chainRootInTransaction). */
  handedHandle?: boolean;
  /** An ORM reference that counts only when `table` names a declared ORM table object. */
  objectOnly?: boolean;
  /** A relation target, read when a query asks for this relation key. */
  relation?: string;
  /** A relational query's request for the relation `table` names. */
  withKey?: boolean;
  /** The schema or database qualifying the reference (`app` in `app.users`). */
  schema?: string;
  /** The SQL writes the name quoted (`"Name"`, `` `Name` ``, `[Name]`), which
   *  keeps its letter case where the dialect would fold an unquoted name. */
  quoted?: boolean;
  type: 'select' | 'insert' | 'update' | 'delete' | 'create' | 'reference';
  location: { line: number; column: number };
  context: string;
  /**
   * True when the statement this reference came from carried a top-level
   * `ON CONFLICT` clause truncated before parsing (Spec 70). The write facts are
   * answered by the prefix; this records that an upsert action was present but
   * unread.
   */
  conflictClauseTruncated?: boolean;
  /**
   * When set, the reference came from the knex-style fluent builder form
   * (`db('t').select(...)`, `db('t').where(...)`, `db('t').first(...)`).
   * These carry a dynamic table string whose name is only meaningful to the
   * lifecycle (schema_usage) rules — the naming-convention and unknown-table
   * checks skip them because a scratch/test table name is not a schema violation,
   * and the cross-domain lifecycle rules exempt tables that are *entirely*
   * query-builder.
   */
  origin?: 'query-builder' | 'collection-adapter' | 'warehouse';
}

/**
 * Configuration for Schema analyzer
 */
export interface SchemaAnalyzerConfig {
  // Database schema analysis
  enableTableUsageTracking?: boolean;
  checkMissingReferences?: boolean;
  checkNamingConventions?: boolean;
  validateQueryPatterns?: boolean;
  /** Spec 58 R1 — report DB-call SQL held in an unresolvable identifier as an
   *  `unresolved-query` coverage diagnostic (rather than silently skipping it).
   *  A diagnostic, not a finding — the code isn't wrong, the analyzer just can't
   *  see the SQL. Default true. */
  reportUnresolvedQueries?: boolean;
  maxQueriesPerFunction?: number;
  requiredSchemas?: string[];
  // In-memory schemas for testing
  schemas?: Array<{
    name: string;
    tables: Array<{
      name: string;
      columns: Array<{ name: string; type: string; }>;
    }>;
  }>;

  // JSON Schema validation
  validateJsonSchemas?: boolean;
  jsonSchemaVersion?: 'draft-04' | 'draft-06' | 'draft-07' | '2019-09' | '2020-12';
  allowedJsonTypes?: string[];

  // Schema validation options
  schemaFilePatterns?: string[];
  dataFilePatterns?: string[];
  schemaDataPairs?: Array<{
    schema: string;
    data: string | string[];
  }>;
  strictMode?: boolean;

  // Spec-17 R2 additions — SQL context detection
  // Default values live in DEFAULT_SCHEMA_CONFIG — the single source of truth.
  sqlTagNames?: string[];           // @see DEFAULT_SCHEMA_CONFIG
  dbBindingNames?: string[];        // @see DEFAULT_SCHEMA_CONFIG
  dbWrapperNames?: string[];        // @see DEFAULT_SCHEMA_CONFIG
  fileGateGlobs?: string[];         // default ['**/*.sql', '**/migrations/**'] — R2.2
  schemaFiles?: string[];           // explicit paths to SQL schema files (e.g., 'snapshots/schema.sql')

  /** Spec 29: Declarative table-source registry for Tier 2 ORM detection */
  tableSources?: TableSourceEntry[];

  /** Spec 70 R1 — the corpus's named SQL dialect, threaded to the migration/DDL
   *  extractors so they parse rather than regex. Null (or absent) means the DDL
   *  facts `cannot-fire` (empty). */
  sqlDialect?: Dialect | null;
  /** Spec 70 (detection) — the named reason when `sqlDialect` is null, so an
   *  undetermined/ambiguous corpus emits a "dialect undetermined" cannot-fire
   *  diagnostic instead of silently reading an empty reference set as clean. */
  sqlDialectReason?: string | null;
}

/**
 * Registry entry for declarative table-source detection.
 * Adding an ORM becomes a config entry, not code.
 */
export interface TableSourceEntry {
  /** Type discriminator for the match shape */
  kind: 'callee' | 'decorator';
  /** The function/method/decorator name to match */
  name: string;
  /** Which argument (0-indexed) holds the table name as a string literal */
  arg: number;
  /** Human-readable description for provenance display */
  description?: string;
  /**
   * Optional: required module path. When set, the call/decorator is only
   * considered if the identifier originates from an import matching this
   * specifier. Example: 'knex' prevents matching a local function also
   * named createTable.
   */
  module?: string;
}

/** One DB-call candidate, split by callee shape so the corpus producer can mirror
 *  `dbCallVerdict`'s identifier / member arms. `sqlArgument` feeds
 *  `identifyHandle`'s sql-argument source; `sqlText` is the resolved SQL
 *  `parseSqlTables` reads — or null when the argument is held in an unresolvable
 *  identifier, in which case `unresolved` carries the identifier + location so the
 *  corpus-side reduction can re-admit the call and emit the `unresolved-query`
 *  coverage diagnostic (Spec 70 1b). `sqlText` and `unresolved` are mutually
 *  exclusive: `resolveQuerySql` returns at most one. `sqlTexts` is set only when
 *  the argument holds several statically known texts (a conditional anywhere in
 *  it, inline or in a constant): every text (with `sqlText` its first), each
 *  parsed (`querySqlTexts`). */
export type DbCallCandidate =
  | {
      readonly calleeType: 'identifier';
      readonly name: string;
      readonly sqlArgument: string | null;
      readonly sqlText: string | null;
      readonly sqlTexts?: readonly string[];
      readonly unresolved: UnresolvedQuery | null;
      readonly location: { line: number; column: number };
      /** The adapter's `callResultDiscarded`: nothing reads what the call
       *  returns. Omitted when it does, or when the language cannot tell. */
      readonly resultDiscarded?: boolean;
      /** Constant values a sibling file of the package supplied to this call's
       *  SQL (its own or a wrapper position's), placed at the call. */
      readonly foreignTexts?: readonly string[];
      /** Every argument read as it would read in a SQL position (`readSqlArguments`),
       *  so a wrapper's learned SQL parameter positions select the argument to
       *  check with no AST. Omitted when no argument could be SQL. */
      readonly args?: readonly (SqlArgReading | null)[];
    }
  | {
      readonly calleeType: 'member';
      readonly method: string;
      readonly root: string;
      readonly receiver: string | null;
      readonly thisField: boolean;
      readonly sqlArgument: string | null;
      readonly sqlText: string | null;
      readonly sqlTexts?: readonly string[];
      readonly unresolved: UnresolvedQuery | null;
      readonly location: { line: number; column: number };
      /** The adapter's `callResultDiscarded`: nothing reads what the call
       *  returns. Omitted when it does, or when the language cannot tell. */
      readonly resultDiscarded?: boolean;
      /** Constant values a sibling file of the package supplied to this call's
       *  SQL (its own or a wrapper position's), placed at the call. */
      readonly foreignTexts?: readonly string[];
      /** The call's receiver root is a transaction handle its enclosing function was handed. */
      readonly handedHandle?: boolean;
      /** `sqlParameterOwner` — set on an unresolved call whose SQL argument is its
       *  enclosing function's own parameter: that function and the position, so
       *  a position the wrapper learned makes the call a pass-through. */
      readonly sqlParamOf?: { readonly fn: string; readonly index: number };
      /** The method wrapper key the call reaches (`SqlForwarding.memberCallKey`),
       *  with every argument's reading, so a method wrapper's learned positions
       *  select the argument to check. Omitted when the receiver's type is unknown. */
      readonly wrapperKey?: string;
      readonly args?: readonly (SqlArgReading | null)[];
    };

/** A function/method span, the projection of one enclosing-function node the
 *  corpus `schema-usage` producer uses to re-home a reference to its innermost
 *  enclosing function with no AST. `name` is `adapter.getNodeName`'s text (null
 *  for an anonymous arrow). */
export type FunctionSpanFact = {
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly name: string | null;
};

/**
 * One file's un-gated schema-usage candidates — the raw, provenance-free extract
 * the corpus `schema-usage` producer re-gates and re-derives (Spec 70 Item 4,
 * step 3). The split mirrors `query-site-candidates`: the provenance-free half of
 * `findTableReferences` — strategies (4)/(5)/(6) ORM / query-builder /
 * collection-adapter — is extracted *and re-homed* here while the AST lives,
 * while the two provenance-dependent strategies (1) tagged-template and (2)
 * DB-call emit raw candidates the corpus producer re-admits and re-homes once
 * `classifyBuildProvenance` has re-derived `dbProvenanced`. `functions` projects
 * every enclosing-function node so the corpus producer can re-home tagged / DB-call
 * references without walking the tree; `hasSqlTag` is the one gate input a corpus
 * producer cannot re-derive (it scans source text).
 */
export type SchemaUsageCandidatesFact = {
  readonly file: string;
  /** Which receiver resolution re-admits this file's calls (Go: package bindings). */
  readonly format: 'typescript' | 'go';
  readonly sourceCode: string;
  readonly hasSqlTag: boolean;
  readonly functions: readonly FunctionSpanFact[];
  readonly stringFragments: readonly StringFragmentFact[];
  readonly tagged: readonly TaggedTemplateCandidate[];
  readonly dbCalls: readonly DbCallCandidate[];
  readonly ormRefs: readonly SchemaUsageFact[];
  /** ORM references naming a table object (Drizzle): each counts only when the
   *  run's ORM schema declares that object. */
  readonly ormObjectRefs: readonly SchemaUsageFact[];
  /** Relation targets this file declares (`components: many(t)`): each `read`
   *  counts when some file's relational query asks for its `key`. */
  readonly ormRelations: readonly { readonly key: string; readonly read: SchemaUsageFact }[];
  /** The relation keys this file's relational queries ask for (`with: { components }`). */
  readonly ormWithKeys: readonly string[];
  readonly queryBuilderRefs: readonly SchemaUsageFact[];
  readonly collectionAdapterRefs: readonly SchemaUsageFact[];
  /** The file's package-level literal string constants (`packageConstants`),
   *  read into its package's statement templates. Omitted when none. */
  readonly packageConstants?: Readonly<Record<string, string>>;
};

/**
 * The serializable projection of `SchemaUsage` (types.ts). The source type is
 * an `interface`, which does not satisfy §4's `Serializable` index-signature
 * arm; the fact is the same data as a plain object-literal shape.
 */
export type SchemaUsageFact = {
  tableName: string;
  /** The schema or database qualifying the reference (`app` in `app.users`). */
  schemaName?: string;
  /** The SQL writes the name quoted, keeping its letter case (see TableReference.quoted). */
  quoted?: boolean;
  filePath: string;
  functionName: string | null;
  functionStartLine?: number | null;
  functionStartColumn?: number | null;
  usageType: 'select' | 'insert' | 'update' | 'delete' | 'create' | 'reference';
  line: number;
  column?: number;
  rawQuery?: string;
  parameters?: string[];
  origin?: 'query-builder' | 'collection-adapter' | 'warehouse';
  /** The ORM identifier the code wrote, when `tableName` was resolved from it
   *  through the schema (`user` for `prisma.user` → table `User`, `sampleOwnership`
   *  → `sample_ownership`). Absent when the code names the table itself. */
  writtenAs?: string;
  /** The write runs on a transaction handle the enclosing function was
   *  handed (a parameter, or a name destructured from one): the caller owns
   *  its transaction boundary (see chainRootInTransaction). */
  handedHandle?: boolean;
};

/** A string-fragment span, the projection of one `string_fragment` leaf the
 *  corpus `schema-usage` producer uses to re-home a *top-level* reference with no
 *  AST. The legacy re-home (`findClosestNodeAt` + `findEnclosingFunctionIdentity`)
 *  returned the deepest node containing the reference — for a table name inside a
 *  SQL string that node is a `string_fragment`, whose start (the content start,
 *  right after the backtick/quote or a `${…}` substitution) becomes the
 *  top-level coordinate. The end is projected so the corpus producer can test
 *  containment. */
export type StringFragmentFact = {
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
};

/** One tagged-template SQL candidate (`sql\`SELECT …\``), extracted un-gated. */
export type TaggedTemplateCandidate = {
  readonly tagName: string;
  readonly templateText: string;
  readonly location: { line: number; column: number };
  /** Nothing reads what the tagged query returns (see {@link DbCallCandidate}). */
  readonly resultDiscarded?: boolean;
};

/**
 * A DB-call whose SQL argument is held in an identifier we cannot statically
 * resolve (imported constant, computed/concatenated expression, call result).
 * The query's table read/write status is unknown — reported as an
 * `unresolved-query` finding rather than silently treated as "no tables".
 */
export interface UnresolvedQuery {
  /** The identifier text at the call site (e.g. `UPSERT_SQL`). */
  identifier: string;
  /** The call-site location. */
  location: { line: number; column: number };
  /** Why the SQL cannot be read, when it is not simply an unreadable operand
   *  (e.g. more statically known texts than the reader will enumerate). */
  reason?: string;
  /** The SQL read with each unreadable part as a `?` placeholder
   *  (`SELECT id FROM t WHERE ?` for `"SELECT id FROM t WHERE " + where`): the
   *  tables its literal part names are certainly used, whatever the rest adds.
   *  Read only for table usage, never as the whole statement. Omitted when no
   *  literal part reads. */
  partialTexts?: readonly string[];
  /** The statement as literal text and names its file declares nowhere
   *  (`packageScopeName`), to be filled from the package's constants; set only
   *  when every other part reads as one text. */
  template?: readonly SqlTemplatePart[];
}

/** One part of a statement template: literal text, or a package-scope name. */
export type SqlTemplatePart = string | { readonly n: string };

/**
 * How one argument of a bare call reads as SQL, were its position a wrapper's SQL
 * parameter — projected provenance-free so the corpus producer can apply a
 * wrapper's learned positions with no AST:
 * - `lit`: a template literal with a substitution, by its source range (parsed as SQL);
 * - `sql`: a string literal's runtime text (escapes resolved), or an identifier
 *   bound to a same-module string constant (its text);
 * - `sqls`: a conditional of literals, or an identifier bound to one — every
 *   statically known text ({@link readSqlValue}) — a conditional anywhere inside
 *   a concatenation, or a concatenation in a conditional's branch;
 * - `param`: a parameter of the named function that declares it (directly or
 *   through a closure) — a pass-through: that function learns the position,
 *   and its callers are checked;
 * - `expr`: anything else that cannot be read — an unresolvable identifier, a
 *   call result, a `.join(…)`, a member read — by its (compacted) text.
 * A structured, numeric, boolean or function argument is not SQL (`null`).
 */
export type SqlArgReading =
  | { readonly k: 'lit'; readonly r: readonly [number, number] }
  | { readonly k: 'sql'; readonly t: string }
  | { readonly k: 'sqls'; readonly t: readonly string[] }
  | { readonly k: 'param'; readonly n: string }
  | { readonly k: 'expr'; readonly n: string; readonly why?: string; readonly tpl?: readonly SqlTemplatePart[] };
