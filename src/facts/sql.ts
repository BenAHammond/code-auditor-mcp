/**
 * Plain facts about where code builds and runs SQL: wrapper functions that hand a parameter to a database call, and the calls into them. Each language's reader produces them.
 */

/**
 * What the `go-sql-wrappers` producer reads in one Go file (languages/go/sqlWrappers.ts):
 * functions that hand a parameter to a database call as its SQL, and calls
 * passing built SQL as an argument (joined to wrappers by the rule).
 */
export type GoSqlWrapperFact =
  | {
      kind: 'wrapper';
      file: string;
      /** Where a call can reach this function by name (Go: its package directory). */
      scope: string;
      /** The database call's line. */
      line: number;
      /** The function's name (a method's name without its receiver). */
      name: string;
      /** The parameter's position among the function's parameters. */
      paramIndex: number;
    }
  | {
      kind: 'wrapper-call';
      file: string;
      /** The scope the called name resolves in (Go: the calling file's package directory). */
      scope: string;
      line: number;
      column: number;
      /** The called name (`getChat` for `getChat(…)` and `r.getChat(…)`). */
      callee: string;
      /** Which argument carries the SQL. */
      argIndex: number;
      enclosingFunction: string;
      /** A value in the SQL is not proven value-free. */
      injected: boolean;
      /** The lines where the unproven SQL is built, ascending (the fix sites). */
      valueLines: number[];
    };

/**
 * What the `lua-sql-calls` producer reads in one Lua file (languages/lua/sqlCalls.ts):
 * query calls, wrappers that hand a parameter to a query call as its SQL, and
 * other calls whose argument reads as SQL (joined to wrappers by the rule).
 */
export type LuaSqlCallFact = LuaQueryCallFact | LuaSqlWrapperFact | LuaSqlWrapperCallFact | LuaUnreadQueryFact;

/** A query call on a handle a known driver built (`pgmoon.new(cfg)`) whose
 *  argument could not be read as SQL (built where the reader cannot follow, or
 *  a statement it does not recognise): a site sql-injection-risk could not judge. */
export type LuaUnreadQueryFact = {
  kind: 'unread';
  file: string;
  line: number;
  column: number;
  /** `query` or `execute`. */
  method: string;
  /** The receiver's text (`pg`). */
  receiver: string;
  /** The driver module that built it (`pgmoon`). */
  driver: string;
};

/** A `<receiver>:query(sql)` / `:execute(sql)` call whose SQL argument reads as SQL. */
export type LuaQueryCallFact = {
  kind: 'query';
  file: string;
  line: number;
  column: number;
  /** `query` or `execute`. */
  method: string;
  /** The receiver expression's text (`self.connector`, `lconn`). */
  receiver: string;
  /** The enclosing function's name, or `top-level`. */
  enclosingFunction: string;
  /** The argument's literal text, each non-literal piece as `?`. */
  sqlText: string;
  /** A raw value sits inside a hand-written quote, or derives from a non-`self` parameter. */
  injected: boolean;
  /** The lines where those raw values enter the SQL text, ascending (the fix sites). */
  valueLines: number[];
};

/** A function that hands its parameter to a query call as the SQL (whole, or as a statement of a batch). */
export type LuaSqlWrapperFact = {
  kind: 'wrapper';
  file: string;
  /** The query call's line. */
  line: number;
  /** The name callers use (`run`, `iterate`). */
  name: string;
  /** The parameter's index among the explicit parameters (a `:` method's `self` not counted). */
  paramIndex: number;
};

/** A call (not a query call) passing an argument that reads as SQL, judged like a query call's. */
export type LuaSqlWrapperCallFact = {
  kind: 'wrapper-call';
  file: string;
  line: number;
  column: number;
  /** The called name (`run` for `run(...)`, `iterate` for `c:iterate(...)`). */
  callee: string;
  /** Which argument carries the SQL. */
  argIndex: number;
  enclosingFunction: string;
  sqlText: string;
  injected: boolean;
  valueLines: number[];
};

/**
 * One dynamic-SQL construction candidate: a `query(`/`execute(` call site whose
 * string argument is built by interpolation or concatenation and is not provably
 * taint-safe. The producer runs the full legacy `checkSQLInjection` extraction —
 * the regex scan, the parameterized-query skip (`query(sql, params)`), the
 * enclosing-call + dynamic-parts safety analysis, and the per-function symbol
 * ordinal — so `analyze` is a pure projection. `enclosingFn` is the bare
 * function label the message interpolates; `symbol` is the full
 * `<enclosingFn>:dynamic-sql-construction[:ordinal]` key the legacy finding
 * carried as `functionName`.
 */
export type DynamicSqlFact = {
  file: string;
  /** 1-based line of the matched query/execute string argument. */
  line: number;
  /** 1-based column of the matched query/execute string argument. */
  column: number;
  /** The enclosing function/method label (`functionIdentityLabel`), or 'top-level'. */
  enclosingFn: string;
  /** The stable per-file symbol key the legacy finding carried as `functionName`. */
  symbol: string;
  /** Go: names from sibling files of the package the site is safe given, if
   *  every one is a package-level `const` there (settled by the rule). */
  siblingConstants?: readonly string[];
  /** Go: the spliced values the file could not prove safe (named in the
   *  message), each with the package names that would settle it. */
  unproven?: readonly { readonly text: string; readonly given?: readonly string[] }[];
};

/**
 * One file's un-gated query-site candidates — the raw, provenance-free extract
 * the corpus `query-sites` producer re-gates (Spec 70 Item 4, step 3). The
 * `query-sites` producer splits: the *sites* (attributed to their enclosing
 * function) are extracted here while the AST lives, because `extractQuerySiteOffsets`
 * + `extractFunctions` need the tree; the *gate* (glob || dbProvenanced ||
 * dbActivity || hasSqlTag) is applied corpus-side once the `receiver-provenance`
 * fixed point supplies the cross-file seed. `hasSqlTag` is the one gate input a
 * corpus producer cannot re-derive (it scans source text), so it is projected
 * here; `dbActivity` travels in `receiver-activity` and `dbProvenanced` is
 * re-derived by `classifyBuildProvenance`. Emits one fragment per TS-family file
 * (null-or-value, like `receiver-activity`), so a file with no sites still marks
 * its presence for the corpus producer.
 */
export type QuerySiteCandidatesFact = {
  readonly file: string;
  /** The format the file was read in; picks the receiver model that judges it. */
  readonly format: string;
  readonly sites: readonly QuerySiteFact[];
  readonly hasSqlTag: boolean;
};

/**
 * One DB-query site, the serializable projection of the located query-site scan
 * (`extractQuerySiteOffsets` over the raw source). Each site is attributed to its
 * innermost enclosing function — `functionLine`/`functionColumn` are the
 * enclosing function's 1-based start coordinate, `null` when the site is
 * top-level (outside any function). `method` is the query mechanism label
 * (`run`/`query`/`all`/`exec`/`SELECT`/…). A function's query count is then the
 * number of sites whose enclosing function is that function — a relation that
 * cannot double-count a nested closure by construction (Spec 69 R2).
 */
export type QuerySiteFact = {
  file: string;
  /** Query site's 1-based start line. */
  line: number;
  /** Query site's 1-based start column. */
  column: number;
  /** Query mechanism label (`run`, `query`, `all`, `exec`, `SELECT`, …). */
  method: string;
  /** Enclosing function's 1-based start line, or null when top-level. */
  functionLine: number | null;
  /** Enclosing function's 1-based start column, or null when top-level. */
  functionColumn: number | null;
  /** Enclosing function's declaration name, or null when anonymous/top-level. */
  functionName: string | null;
  /** For a SQL string site, the call it is passed to, as the receiver step
   *  judges it; null when nothing sends it (passed to no call, or to one of the
   *  file's own functions whose body makes no call). Absent for a site that is
   *  itself an execution call (`.run(`), and for a language that reads its
   *  round trips from the tree (Go), whose sites are each a database call. */
  handle?: QuerySiteHandle | null;
};

/** The identity of the call that sends a query site's statement — the
 *  `handleIdentity` projection the corpus step re-folds into a handle verdict. */
export type QuerySiteHandle = {
  readonly calleeType: 'identifier' | 'member';
  readonly name: string | null;
  readonly root: string | null;
  readonly receiver: string | null;
  readonly method: string | null;
  readonly thisField: boolean;
  readonly thisHeritage: string | null;
  readonly sqlArg: string | null;
  readonly siteReceiver: string | null;
  readonly scope: number;
};

/** A database dialect that has discovery queries. */
export type Dialect = 'postgresql' | 'mysql' | 'sqlite';

/** A warehouse SQL dialect a project declares beside its main one (a Snowflake
 *  driver beside a Postgres one). A statement the main grammar rejects is
 *  retried under it; the tables it names live in the warehouse, outside the
 *  project's migration catalog. */
export type WarehouseDialect = 'snowflake';
