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
