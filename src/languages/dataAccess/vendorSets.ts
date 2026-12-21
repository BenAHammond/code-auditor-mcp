/**
 * The vendor surfaces a run knows (methods and handle types of installed database clients) and the name sets derived from them. Plain data and pure derivation; resolving them from installed packages happens in src/analyzers/vendorSurfaces.ts.
 */

import path from 'node:path';

/**
 * The eleven vendor surfaces the analyzer derives its method sets from. Each is a
 * resolved member-name set, or `null` when the vendor's declaration could not be
 * resolved from the tree. The names are exactly the declaration *types* the seven
 * packages publish; the *selection* of which members are eager I/O / table verbs /
 * join verbs is a documented judgment (specs/vendor-replica-probes.md).
 */
export interface VendorSurfaces {
  kyselyQueryCreator: ReadonlySet<string> | null;
  kyselySelectQueryBuilder: ReadonlySet<string> | null;
  betterSqlite3Statement: ReadonlySet<string> | null;
  betterSqlite3Database: ReadonlySet<string> | null;
  nodeSqliteStatement: ReadonlySet<string> | null;
  nodeSqliteDatabase: ReadonlySet<string> | null;
  d1Database: ReadonlySet<string> | null;
  d1PreparedStatement: ReadonlySet<string> | null;
  /** The `Pool` declaration from `@types/pg` — `query` is its eager-execution member. */
  pgPool: ReadonlySet<string> | null;
  /** The `Connection` declaration from `mysql2` — `execute` is its eager-execution member. */
  mysql2Connection: ReadonlySet<string> | null;
  /** The union of generated `*Delegate` member names from `.prisma/client`, or null
   *  when the generated client is not present in the analyzed tree. */
  prismaVerbs: ReadonlySet<string> | null;
  /** One record per (package, type) resolution attempt — the probe's evidence. */
  resolutions: readonly VendorResolution[];
}

/** One (package, type) resolution attempt: where it resolved, at what version,
 *  and — when it did not — the reason naming what could not be resolved. */
export interface VendorResolution {
  pkg: string;
  type: string;
  /** The resolved `.d.ts` path, or `null` when unresolvable. */
  path: string | null;
  /** The installed package version, or `null` when the package is absent. */
  version: string | null;
  /** Human-readable reason when `path` is null (empty when resolved). */
  reason: string | null;
}

/** The every-surface-null surface set — used when there is no project root (the
 *  vertical slice tests, the raw extractor's direct-call API). */
export const EMPTY_VENDOR_SURFACES: VendorSurfaces = {
  kyselyQueryCreator: null,
  kyselySelectQueryBuilder: null,
  betterSqlite3Statement: null,
  betterSqlite3Database: null,
  nodeSqliteStatement: null,
  nodeSqliteDatabase: null,
  d1Database: null,
  d1PreparedStatement: null,
  pgPool: null,
  mysql2Connection: null,
  prismaVerbs: null,
  resolutions: [],
};

/** The derived method sets the analyzer actually reads — the result of applying
 *  the documented selection judgment to the resolved surfaces. Threaded on the
 *  scan context so the loop-query / data-access discriminators read the resolved
 *  sets rather than the module-level constants they replaced. */
export interface DerivedVendorSets {
  eagerMethods: ReadonlySet<string>;
  ormTableVerbs: ReadonlySet<string>;
  ormJoinVerbs: ReadonlySet<string>;
  /** The Prisma model verbs derived from the generated `.prisma/client` `*Delegate`
   *  declarations, or null when the generated client is absent. No hand-kept
   *  fallback: an absent client means the Prisma object-form admitter cannot
   *  confirm a verb and the site is `unproven` (never a stale snapshot). */
  prismaVerbs: ReadonlySet<string> | null;
  /** The cross-driver eager-execution surface — the union of the resolved
   *  D1PreparedStatement / better-sqlite3 / node:sqlite statement+database
   *  surfaces plus `query` (pg) and `execute` (mysql2). Null when no driver
   *  resolves (the site is `unproven`), never a fallback list. */
  eagerExecutionMethods: ReadonlySet<string> | null;
}

/** Add every member of `names` that the surface publishes into `out`. */
function addIfPublished(
  surface: ReadonlySet<string> | null,
  names: readonly string[],
  out: Set<string>,
): void {
  if (!surface) return;
  for (const name of names) if (surface.has(name)) out.add(name);
}

/**
 * Derive the method sets the analyzer reads. Three of them (`eagerMethods`,
 * `ormTableVerbs`, `ormJoinVerbs`) are the union of the analyzer's irreducible
 * cross-vendor grammar (the baseline, present regardless of what resolves) and the
 * per-run *probe* — the methods only a specific vendor publishes that the baseline
 * lacks. Two more are resolved *entirely* from the tree, with no baseline:
 *
 *   - `prismaVerbs` — the union of the generated `.prisma/client` `*Delegate`
 *     member names. No hand-kept fallback: where `.prisma/client` is not generated,
 *     the set is null and the site is `unproven` with that reason.
 *   - `eagerExecutionMethods` — the cross-driver eager-execution surface, the union
 *     of whichever driver surfaces resolve (D1PreparedStatement; better-sqlite3 and
 *     node:sqlite statement+database; `query` from pg; `execute` from mysql2).
 *     Null when no driver resolves, never a fallback list.
 *
 * The baseline is not a copy of any single vendor's declaration: it is the
 * analyzer's accumulated judgment of the generic SQL-driver/builder grammar, the
 * cross-vendor union no one vendor is the authority for (the same criterion that
 * keeps the seven irreducible lists). The probe supplies exactly what that grammar
 * misses and only a vendor publishes — `iterate` (better-sqlite3), `mergeInto` /
 * `replaceInto` and `fullJoin` / `*JoinLateral` (Kysely).
 *
 * @param s - The resolved vendor surfaces to derive the analyzer's method sets from.
 * @returns The derived method sets (`eagerMethods`, `ormTableVerbs`, `ormJoinVerbs`,
 *   `prismaVerbs`, `eagerExecutionMethods`) the data-access analyzer reads.
 */
export function deriveVendorSets(s: VendorSurfaces): DerivedVendorSets {
  // Irreducible baseline: the generic eager-I/O and builder-verb grammar.
  const eagerMethods = new Set<string>([
    'query', // generic driver abstraction (handle.query)
    'run', 'all', 'get', 'first', 'raw', 'exec', 'batch', // generic eager I/O
  ]);
  const ormTableVerbs = new Set<string>(['selectFrom', 'deleteFrom', 'insertInto', 'updateTable']);
  const ormJoinVerbs = new Set<string>(['join', 'leftJoin', 'rightJoin', 'innerJoin']);

  // Per-run probe additions — absent when the vendor is unresolvable (unproven).
  addIfPublished(s.betterSqlite3Statement, ['iterate'], eagerMethods);
  addIfPublished(s.kyselyQueryCreator, ['mergeInto', 'replaceInto'], ormTableVerbs);
  if (s.kyselySelectQueryBuilder) {
    for (const m of s.kyselySelectQueryBuilder) {
      if (m.endsWith('Join') || m.endsWith('JoinLateral')) ormJoinVerbs.add(m);
    }
  }

  // Eager-execution surface — the cross-driver union of resolved statement/database
  // surfaces, plus pg's `query` and mysql2's `execute`. Null when nothing resolves
  // (the site is `unproven`); a tree with only better-sqlite3 gets better-sqlite3's
  // methods and nothing else.
  const eagerExecutionMethods = new Set<string>();
  let anyEagerDriverResolved = false;
  const unionSurface = (surface: ReadonlySet<string> | null): void => {
    if (!surface) return;
    anyEagerDriverResolved = true;
    for (const m of surface) eagerExecutionMethods.add(m);
  };
  unionSurface(s.d1PreparedStatement);
  unionSurface(s.betterSqlite3Statement);
  unionSurface(s.betterSqlite3Database);
  unionSurface(s.nodeSqliteStatement);
  unionSurface(s.nodeSqliteDatabase);
  if (s.pgPool) {
    anyEagerDriverResolved = true;
    if (s.pgPool.has('query')) eagerExecutionMethods.add('query');
  }
  if (s.mysql2Connection) {
    anyEagerDriverResolved = true;
    if (s.mysql2Connection.has('execute')) eagerExecutionMethods.add('execute');
  }

  return {
    eagerMethods,
    ormTableVerbs,
    ormJoinVerbs,
    prismaVerbs: s.prismaVerbs,
    eagerExecutionMethods: anyEagerDriverResolved ? eagerExecutionMethods : null,
  };
}
