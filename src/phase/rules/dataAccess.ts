/**
 * Spec 68 §3.2 — the data-access rules, migrated to `analyze(ctx)`.
 *
 * The three rules here read the `data-access-calls` fact (a flat array of
 * `ResolvedQuery`, one per DB call) and do pure classification. Every signal
 * they need was pre-computed by the producer where the AST lived —
 * `hasSqlInjectionRisk` / `sqlEscaped` (sql-injection-risk), `tables`
 * (complex-query), `hasFilter` / `queryText` (unfiltered-query) — so `analyze`
 * never touches a tree, an adapter, or source text.
 *
 * The violation logic is re-homed verbatim from `UniversalDataAccessAnalyzer`
 * (`analyzeQuery` + `checkViolations` + the write/read classifiers). It is
 * copied, not imported, because that analyzer is deleted in §15 and the rule
 * must not couple the new pipeline to a class that is about to disappear. The
 * tenant-tier predicate is imported from `orgFilterTiers.ts` — a pure module
 * free of analyzer/pipeline imports that §15 keeps.
 *
 * Not here, by design:
 *   - `hardcoded-connection` — walks string literals, a different extraction
 *     than resolved queries; not a `data-access-calls` fact.
 *   - `loop-query` — walks loop structure (N+1), not a resolved-call fact.
 *   - The Go arm — `sql-injection-risk` / `unfiltered-query` / `complex-query` /
 *     `missing-org-filter` declare `go` (§9): the Node extraction is
 *     adapter-agnostic, so the same four rules evaluate a Go AST via the
 *     tree-sitter Go grammar rather than reporting a dishonest `notApplicable`.
 */

import { describeFunctionLabel } from '../../core/functionLabels.js';
import { basename, dirname } from 'node:path';
import { declareNeeds } from '../languageCoverage.js';
import { idiomFor } from '../idioms.js';
import type {
  RuleDefinition,
  Finding,
  ResolvedQuery,
  ThresholdValues,
  ResolutionFact,
} from '../types.js';
import type { Severity, Resolution } from '../../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import {
  buildOrgFilterTierSet,
  tableRequiresOrgFilter,
  hasOrganizationFilter,
  type OrgFilterConfig,
} from '../../core/orgFilterTiers.js';
import type { GoSqlWrapperFact, LuaSqlCallFact } from '../../facts/sql.js';

const DISMISS = 'dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).';

/** The shared declaration for the data-access rules in this slice. The
 *  Node extraction is adapter-agnostic (`findNodes` + provenance), so the same
 *  four rules evaluate a Go AST (§9): `go` is declared alongside the
 *  TypeScript family rather than reporting a dishonest `notApplicable`. */
const DATA_ACCESS_NEEDS = declareNeeds({
  typescript: { reads: ['data-access-calls'] },
  go: { reads: ['data-access-calls'] },
});
type DataAccessNeeds = typeof DATA_ACCESS_NEEDS;

/** A call that runs SQL, as sql-injection-risk judges it: a query call, or a call into a wrapper that runs its argument. */
interface SqlRunSite {
  file: string;
  line: number;
  column: number;
  name: string;
  enclosingFunction: string;
  injected: boolean;
  valueLines: number[];
  /** What runs the SQL, for the remedy (`db:query`, `run (which runs it at db.lua:4)`). */
  runs: string;
  /** For a wrapper call: where inside the wrapper the SQL runs, as `file:line`. */
  through?: string;
}

/** The SQL facts a language's reader produces; a wrapper's or call's `scope`, when present, is where the name resolves (Go: its package; Lua has none). */
type SqlFact = GoSqlWrapperFact | LuaSqlCallFact;
type SqlWrapperCall = Extract<SqlFact, { kind: 'wrapper-call' }>;

/**
 * The one wrapper join, for every language: a call is a site where SQL runs
 * when a wrapper of its callee's name, reachable from its scope, takes the SQL
 * at that argument position. The site names where inside the wrapper it runs.
 * @param facts - A language's wrapper and wrapper-call facts (others ignored).
 * @returns The site a wrapper call runs SQL at, or undefined when no wrapper takes it.
 */
function wrapperCallResolver(facts: readonly SqlFact[]): (call: SqlWrapperCall) => SqlRunSite | undefined {
  const keyOf = (f: SqlFact, name: string, index: number): string => `${'scope' in f ? f.scope : ''}#${name}#${index}`;
  const wrappers = new Map<string, { file: string; line: number }>();
  for (const f of facts) {
    if (f.kind !== 'wrapper') continue;
    const key = keyOf(f, f.name, f.paramIndex);
    if (!wrappers.has(key)) wrappers.set(key, f);
  }
  return (call) => {
    const wrapper = wrappers.get(keyOf(call, call.callee, call.argIndex));
    if (!wrapper) return undefined;
    const through = `${basename(wrapper.file)}:${wrapper.line}`;
    return { ...call, name: call.callee, runs: `${call.callee} (which runs it at ${through})`, through };
  };
}

/** `sql-injection-risk` reads Lua through its own fact: a query call whose SQL
 *  argument is read into literal, escaped and raw pieces (languages/lua/sqlCalls.ts). Go
 *  adds the SQL a caller hands to a wrapper that runs it (languages/go/sqlWrappers.ts). */
const SQL_INJECTION_NEEDS = declareNeeds({
  typescript: { reads: ['data-access-calls'] },
  go: { reads: ['data-access-calls', 'go-sql-wrappers'] },
  lua: { reads: ['lua-sql-calls'] },
});
type SqlInjectionNeeds = typeof SQL_INJECTION_NEEDS;

/** `missing-org-filter` additionally reads the `resolution` corpus fact for
 *  Tier 3 (DDL-discovered) tenancy. */
const MISSING_ORG_FILTER_NEEDS = declareNeeds({
  typescript: { reads: ['data-access-calls', 'resolution'] },
  go: { reads: ['data-access-calls'] },
});
type MissingOrgFilterNeeds = typeof MISSING_ORG_FILTER_NEEDS;

const META = RULE_REGISTRY;

// ── Write/read classifiers (re-homed from UniversalDataAccessAnalyzer) ──────
//
// Spec 70 R2 — the write/upsert/insert facts are AST-derived by the producer
// (sites #3/#6): the regex bodies (`hasWriteVerb`, `hasMassWriteVerb`,
// `isUpsertForm`, `isRawSqlInsert`, `rawInsertColumnList`) are gone. The rule
// reads `call.isWrite` / `call.isMassWrite` / `call.isUpsert` / `call.isRawInsert`
// / `call.insertColumns` / `call.sqlWhereColumns` — each absent (false/empty/null)
// when the corpus named no dialect or the argument failed to parse, which is
// `cannot-fire`, not a negative verdict.

/** True when a call is an unfiltered write: a mass-write fact (`isMassWrite`)
 *  with no row-limiting filter. A Kysely `updateTable` builder verb is folded
 *  into `isMassWrite` by the producer; upserts are excluded by `isUpsert`. */
function isUnfilteredWrite(call: ResolvedQuery): boolean {
  if (call.isUpsert) return false;
  return call.isMassWrite && !call.hasFilter;
}

/**
 * True when a call is an unfiltered *read* of a tenant table: a filterless read
 * against a table carrying declared tenancy across all three tiers — config
 * (Tiers 1–2) AND DDL discovery (Tier 3, from the `resolution` fact). The
 * read half once read Tiers 1–2 only, so a DDL-only tenant table's filterless
 * read was missed (§69 Fix 4).
 */
function isUnfilteredRead(
  call: ResolvedQuery,
  thresholds: ThresholdValues,
  resolution: ResolutionFact,
): boolean {
  return !call.hasFilter
    && !call.isWrite
    && tableRequiresOrgFilter(call.tables, buildTierSet(thresholds, resolution));
}

/**
 * True when the query's parsed WHERE tree names one of the tenant columns as a
 * predicate operand — the AST form of site #5's SQL comparison arm. `null`
 * means no SQL was parsed (cannot-fire), in which case the ORM text shapes in
 * `hasOrganizationFilter` still apply.
 */
function hasSqlTenantPredicate(call: ResolvedQuery, tenantColumns: ReadonlySet<string>): boolean {
  const cols = call.sqlWhereColumns;
  if (cols == null) return false;
  // A builder's raw-template columns are its schema's field names
  // (`organizationId`); the tenant columns are SQL names (`organization_id`).
  const tenant = new Set([...tenantColumns].map(columnKey));
  return cols.some((c) => tenantColumns.has(c) || tenant.has(columnKey(c)));
}

/** A column name with case and underscores dropped, so a schema field (`organizationId`) meets its SQL column (`organization_id`). */
function columnKey(name: string): string {
  return name.replace(/_/g, '').toLowerCase();
}

/**
 * The tenant-scoping tier set from config thresholds + the `resolution` fact
 * (Tier 3 DDL discovery). Both `unfiltered-query` (read half) and
 * `missing-org-filter` derive their tier set here, so Tier 3 is never dropped
 * from one and not the other (§69 Fix 4).
 */
function buildTierSet(thresholds: ThresholdValues, resolution: ResolutionFact) {
  const ddlTableColumns: Record<string, string[]> = {};
  for (const table of resolution.tables) {
    // A column unique on its own holds one row per value: it identifies the
    // row, so it cannot partition rows among tenants. A `tenant_id` with a
    // one-column unique index holding an auth provider's user id is an
    // identity, not tenancy. A composite key's member (`UNIQUE (workspace_id,
    // slug)`) still partitions.
    ddlTableColumns[table.name] = table.columns.filter((c) => !c.soleUnique).map((c) => c.name);
  }
  return buildOrgFilterTierSet(
    {
      orgFilterTables: asStringArray(thresholds.orgFilterTables),
      orgFilterColumns: asStringArray(thresholds.orgFilterColumns),
      schemas: (thresholds.schemas as OrgFilterConfig['schemas']) ?? [],
    },
    ddlTableColumns,
  );
}

function asStringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) ? (v as string[]) : undefined;
}

/** Compute the next stable violation symbol key for a (function, method) pair. */
function nextSymbol(
  fnName: string,
  method: string,
  symbolOrdinals: Map<string, number>,
): string {
  const baseSymbol = `${fnName}:${method}`;
  const ordinal = (symbolOrdinals.get(baseSymbol) ?? 0) + 1;
  symbolOrdinals.set(baseSymbol, ordinal);
  return ordinal > 1 ? `${baseSymbol}:${ordinal}` : baseSymbol;
}

// ── sql-injection-risk ──────────────────────────────────────────────────────

const sqlInjectionRisk: RuleDefinition<SqlInjectionNeeds> = {
  id: 'sql-injection-risk',
  analyzer: 'data-access',
  needs: SQL_INJECTION_NEEDS,
  severity: 'critical',
  message: META['sql-injection-risk'].message,
  docs: META['sql-injection-risk'].docs,
  thresholds: META['sql-injection-risk'].thresholds,
  samples: META['sql-injection-risk'].samples,
  dispositions: [
    { key: 'clean', description: 'The query is parameterized or otherwise not string-interpolated — no injection risk.' },
    { key: 'escaped', description: 'The query string-interpolates a manually quote-escaped value — risk downgraded to high.' },
    { key: 'injected', description: 'The query string-interpolates an unescaped value — a genuine SQL injection risk.' },
  ],
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    const ordinals = new Map<string, number>();

    // Lua: the call's SQL argument reads as SQL (its receiver proof); a raw
    // value inside a hand-written quote, or from a non-`self` parameter, is
    // injected. A call to a wrapper (a function that hands that argument to a
    // query call as its SQL) is judged where its caller builds the SQL.
    const luaFacts = ctx.facts['lua-sql-calls'] ?? [];
    const luaWrapperCall = wrapperCallResolver(luaFacts);
    const luaSites: SqlRunSite[] = [];
    // Go: a wrapper call is judged on the SQL it passes when a function of
    // that name in the same scope (Go: package) hands that parameter to a database call.
    const goFacts = ctx.facts['go-sql-wrappers'] ?? [];
    const goWrapperCall = wrapperCallResolver(goFacts);
    for (const f of goFacts) {
      const site = f.kind === 'wrapper-call' ? goWrapperCall(f) : undefined;
      if (site) luaSites.push(site);
    }
    for (const f of luaFacts) {
      if (f.kind === 'query') {
        luaSites.push({ ...f, name: f.method, runs: `${f.receiver}:${f.method}` });
      } else if (f.kind === 'wrapper-call') {
        const site = luaWrapperCall(f);
        if (site) luaSites.push(site);
      } else if (f.kind === 'unread') {
        // A query on a driver's handle whose SQL could not be read: not judged,
        // so an unproven site of this rule, never a silent clean.
        ctx.emitDiagnostic?.({
          analyzerName: 'schema',
          kind: 'cannot-fire',
          message: `${f.receiver}:${f.method} runs on a ${f.driver} handle, but its argument could not be read as SQL (built elsewhere, or a statement the SQL reader does not recognise): sql-injection-risk could not judge this query.`,
          file: f.file,
          line: f.line,
          details: { affectedRules: ['sql-injection-risk'], cause: 'unread-sql', receiver: f.receiver, driver: f.driver },
        });
      }
    }
    for (const call of luaSites) {
      ctx.emitCandidate?.({
        ruleId: 'sql-injection-risk',
        file: call.file,
        span: { line: call.line, column: call.column },
        disposition: call.injected ? 'injected' : 'clean',
      });
      if (!call.injected) continue;
      // Reported where the value is spliced into the SQL (where the fix goes),
      // naming the call that runs it.
      const line = call.valueLines[0] ?? call.line;
      out.push({
        ruleId: 'sql-injection-risk',
        severity: 'critical',
        message: call.through
          ? `Potential SQL injection risk in ${call.name} (the SQL built here is passed at line ${call.line} and runs at ${call.through}). Use parameterized queries.`
          : line === call.line
            ? `Potential SQL injection risk in ${call.name}. Use parameterized queries.`
            : `Potential SQL injection risk in ${call.name} (the SQL built here runs at line ${call.line}). Use parameterized queries.`,
        file: call.file,
        line,
        column: line === call.line ? call.column : 1,
        symbol: nextSymbol(call.enclosingFunction, call.name, ordinals),
        resolution: {
          action: 'parameterize',
          summary: idiomFor(call.file, 'sqlSpliceRemedy')(call.runs),
          symbols: [call.name],
          files: [call.file],
          lines: [...new Set([...call.valueLines, call.line])],
        },
      });
    }

    for (const call of ctx.facts['data-access-calls'] ?? []) {
      // A receiver never proven a DB handle was not judged: the site is a
      // cannot-fire receiver diagnostic, never a `clean` candidate.
      if (call.handleVerdict?.kind === 'unproven') continue;
      // Directive H — emit the candidate with the disposition the classifier
      // assigns, including `clean` for a site that inspected clean.
      ctx.emitCandidate?.({
        ruleId: 'sql-injection-risk',
        file: call.file,
        span: { line: call.line, column: call.column },
        disposition: !call.hasSqlInjectionRisk ? 'clean' : (call.sqlEscaped ? 'escaped' : 'injected'),
      });

      if (!call.hasSqlInjectionRisk) continue;
      const symbol = nextSymbol(call.enclosingFunction ?? 'top-level', call.method ?? '', ordinals);

      if (call.sqlEscaped) {
        out.push({
          ruleId: 'sql-injection-risk',
          severity: 'high',
          message: `Interpolated SQL in ${call.method} — verify escaping is sufficient. Use parameterized queries.`,
          file: call.file,
          line: call.line,
          column: call.column,
          symbol,
          resolution: {
            action: 'parameterize',
            summary: `The SQL in ${call.method} interpolates a manually quote-escaped value. Quote-doubling defends only the single-quote case (not backslash escapes, unicode quote variants, or numeric/identifier positions) — replace the interpolation with a parameterized query (\`?\`, \`$1\`, or \`:name\`) for a full guarantee.`,
            symbols: [call.method ?? ''],
            files: [call.file],
            lines: [call.line],
          },
        });
      } else {
        out.push({
          ruleId: 'sql-injection-risk',
          severity: 'critical',
          message: `Potential SQL injection risk in ${call.method}. Use parameterized queries.`,
          file: call.file,
          line: call.line,
          column: call.column,
          symbol,
          resolution: {
            action: 'parameterize',
            summary: `Replace the string-interpolated SQL in ${call.method} with a parameterized query — bind values via the driver's placeholder form (\`?\`, \`$1\`, or \`:name\`) instead of concatenating them into the statement.`,
            symbols: [call.method ?? ''],
            files: [call.file],
            lines: [call.line],
          },
        });
      }
    }
    return out;
  },
};

// ── complex-query ───────────────────────────────────────────────────────────

const complexQuery: RuleDefinition<DataAccessNeeds> = {
  id: 'complex-query',
  analyzer: 'data-access',
  needs: DATA_ACCESS_NEEDS,
  severity: 'high',
  message: META['complex-query'].message,
  docs: META['complex-query'].docs,
  thresholds: META['complex-query'].thresholds,
  thresholdRationale: META['complex-query'].thresholdRationale,
  samples: META['complex-query'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    const ordinals = new Map<string, number>();
    const joinedTableCount = num(ctx.thresholds, 'joinedTableCount', 4);

    for (const call of ctx.facts['data-access-calls']) {
      const joined = call.joinedTables ?? call.tables.length;
      if (joined <= joinedTableCount) continue;
      out.push({
        ruleId: 'complex-query',
        severity: 'high',
        message: call.joinedDistinctTables !== undefined && call.joinedDistinctTables < joined
          ? `Query joins ${joined} relations (${call.joinedDistinctTables} distinct tables) in one query, more than the limit of ${joinedTableCount}.`
          : `Query joins ${joined} tables in one query, more than the limit of ${joinedTableCount}.`,
        suggestion:
          'Check that each joined table is needed for the columns or filters this query returns, and drop the ones that are not. ' +
          'If the join is the shape the data needs and is used in several places, move it into a view and select from that.',
        file: call.file,
        line: call.line,
        column: call.column,
        // §7 — one symbol per finding. Without this, two complex queries in the
        // same file collide on `[rule, file, '']` and dedup/baseline folds them.
        symbol: nextSymbol(call.enclosingFunction ?? 'top-level', call.method ?? '', ordinals),
      });
    }
    return out;
  },
};

// ── unfiltered-query ────────────────────────────────────────────────────────

const unfilteredQuery: RuleDefinition<MissingOrgFilterNeeds> = {
  id: 'unfiltered-query',
  analyzer: 'data-access',
  needs: MISSING_ORG_FILTER_NEEDS,
  severity: 'high',
  message: META['unfiltered-query'].message,
  docs: META['unfiltered-query'].docs,
  thresholds: META['unfiltered-query'].thresholds,
  samples: META['unfiltered-query'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    const ordinals = new Map<string, number>();
    const joinedTableCount = num(ctx.thresholds, 'joinedTableCount', 4);

    for (const call of ctx.facts['data-access-calls']) {
      // Spec 55 R5 — reproduce the old `analyzeQuery` priority: `complex-query`
      // ('high', tables > joinedTableCount) wins over `unfiltered-query`
      // ('medium'). A join-heavy unfiltered write is one finding, not two.
      if (call.tables.length > joinedTableCount) continue;

      const isWrite = isUnfilteredWrite(call);
      const isRead = isUnfilteredRead(call, ctx.thresholds, ctx.facts['resolution']);
      if ((!isWrite && !isRead) || call.tables.length === 0) continue;

      const kind = isWrite ? 'write' : 'read';
      const subject = kind === 'read' ? `tenant table ${call.tables.join(', ')}` : call.tables.join(', ');
      const symbol = nextSymbol(call.enclosingFunction ?? 'top-level', call.method ?? '', ordinals);

      out.push({
        ruleId: 'unfiltered-query',
        severity: 'high',
        message: `Unfiltered ${kind} on ${subject} has no WHERE/HAVING/LIMIT`,
        suggestion: kind === 'write'
          ? `Add a WHERE clause naming the rows this statement should change (by id, or by the tenant key): as written it changes every row of ${call.tables.join(', ')}. ` +
            `If changing every row is the intent (a reset or a full cleanup), keep it and ${DISMISS}`
          : `Filter the read on the tenant key (e.g. \`WHERE org_id = $1\`) so one tenant cannot read another's rows, or bound it with LIMIT. ` +
            `If every row is meant to be read (an admin export, a small lookup table), keep it and ${DISMISS}`,
        file: call.file,
        line: call.line,
        column: call.column,
        symbol,
      });
    }
    return out;
  },
};

/** Read a numeric threshold with a documented fallback (default from
 *  `DEFAULT_DATA_ACCESS_CONFIG.performanceThresholds`). */
function num(t: ThresholdValues, key: string, fallback: number): number {
  const v = t[key];
  return typeof v === 'number' ? v : fallback;
}

/**
 * True when a query's predicate is an equality lookup on one of the table's
 * *natural* UNIQUE columns — the bootstrap-lookup signal. A predicate that
 * binds a natural unique key is a lookup by that key (the row is identified by
 * its key, not by tenant), so tenant scoping is structurally unnecessary. Only
 * the *equality* spellings count: `<`/`IN`/`LIKE` on a unique column admit
 * multiple rows and must still carry a tenant predicate.
 *
 * Two exclusions, both from the Thing 1 correction:
 *
 *   - PRIMARY KEY columns are excluded upstream (a surrogate PK is the IDOR
 *     surface, not a bootstrap lookup).
 *   - The raw-SQL comparison form is scoped to WHERE clauses only: a
 *     `JOIN … ON monitor.id = a.monitor_id` equality scopes how rows match,
 *     not which rows return, so it is never a bootstrap lookup.
 *
 *   - Drizzle member access:  `eq(apiKey.prefix, …)` → `prefix`
 *   - Drizzle raw template:   sql`${apiKey.prefix} = ${v}` or sql`lower(${apiKey.prefix}) = ${v}` → `prefix` (no OR)
 *   - positional Knex form:   `.where('prefix', value)` → `prefix`
 *   - raw SQL comparison:     `WHERE prefix = ?` → `prefix`
 *
 * Matching is case-insensitive against the union of DDL SQL names and Drizzle
 * JS/SQL names (both stored in the catalog), so `eq(apiKey.hashedToken, …)`
 * resolves to `hashed_token` via the JS name while `WHERE hashed_token = ?`
 * resolves via the SQL name. `uniqueColumns` is pre-lowercased by the caller.
 * `queryColumns` are the columns the query's WHERE names, read against its
 * tables: a raw-template match counts only when it is one of them.
 */
function hasUniqueColumnFilter(text: string, uniqueColumns: ReadonlySet<string>, queryColumns: readonly string[] | null = null): boolean {
  // `eq(ident.col, …)` — the Drizzle equality helper, member-access spelling.
  // `eq(…)` is only a filter helper, never a JOIN condition, so it is safe to
  // match anywhere in the query text.
  const eqMemberRe = /\beq\s*\(\s*[A-Za-z_$][\w$]*\s*\.\s*([A-Za-z_$][\w$]*)\s*[,)]/g;
  for (const m of text.matchAll(eqMemberRe)) {
    if (uniqueColumns.has(m[1].toLowerCase())) return true;
  }
  // `.where('col', value)` — the Knex/positional two-argument equality form. The
  // three-argument `.where('col', '>', value)` form is NOT equality, so the
  // negative lookahead rejects a second quoted operand before the `,`/`)`.
  const wherePosRe = /\.where\s*\(\s*['"]([^'"]+)['"]\s*,\s*(?!['"][^'"]*['"]\s*[,)])/g;
  for (const m of text.matchAll(wherePosRe)) {
    if (uniqueColumns.has(m[1].toLowerCase())) return true;
  }
  // sql`${t.col} = ${v}` — a Drizzle raw-template predicate. It is a key
  // lookup only when the template has no OR (a disjunct on another column
  // admits other rows). The column may be case-folded (`lower(${t.slug}) = …`):
  // matching a unique key without regard to case still picks the row by its key.
  for (const tm of text.matchAll(/\bsql\s*`([^`]*)`/g)) {
    if (/\bOR\b/i.test(tm[1])) continue;
    for (const em of tm[1].matchAll(/(^|[^\w$(])(?:(?:lower|upper)\s*\(\s*)?\$\{\s*[A-Za-z_$][\w$]*\s*\.\s*([A-Za-z_$][\w$]*)\s*\}(?:\s*\))?\s*=\s*[^=]/gi)) {
      // Only a column of a table the query reads (`queryColumns`), never a value's property (`${input.slug}`).
      if (uniqueColumns.has(em[2].toLowerCase()) && (queryColumns ?? []).includes(em[2])) return true;
    }
  }
  // `col = ?` / `col == ?` — a raw-SQL equality predicate, but ONLY within a
  // WHERE clause. A JOIN … ON equality (`monitor.id = a.monitor_id`) scopes how
  // rows match, not which rows return, so it must not count as a bootstrap
  // lookup (Thing 1 correction — the openstatus `monitors.go` three-table join).
  const whereRe = /\bWHERE\b/gi;
  for (const wm of text.matchAll(whereRe)) {
    const afterWhere = text.slice(wm.index + wm[0].length);
    const body = afterWhere.split(/\b(?:GROUP\s+BY|ORDER\s+BY|HAVING|LIMIT|OFFSET|UNION)\b/i)[0];
    const rawEqRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b\s*==?\s*[^=]/g;
    for (const em of body.matchAll(rawEqRe)) {
      if (uniqueColumns.has(em[1].toLowerCase())) return true;
    }
  }
  return false;
}

/** The lowercased natural-UNIQUE columns of the named tables, unioned — the set
 *  `hasUniqueColumnFilter` matches a filter-column token against. Read from the
 *  resolution fact's per-column `unique` flag: only natural UNIQUE is included,
 *  never a PRIMARY KEY (the IDOR surface). A table with no catalog entry (or
 *  none declared) contributes nothing. */
function uniqueColumnsForTables(tables: string[], resolution: ResolutionFact): ReadonlySet<string> {
  const set = new Set<string>();
  for (const name of tables) {
    const entry = resolution.tables.find((t) => t.name === name);
    if (!entry) continue;
    for (const col of entry.columns) {
      if (col.unique) set.add(col.name.toLowerCase());
    }
  }
  return set;
}

// ── missing-org-filter ──────────────────────────────────────────────────────

/** The lowercased PRIMARY KEY columns of the named tables. */
function primaryKeyColumns(tables: readonly string[], resolution: ResolutionFact): Set<string> {
  return new Set(tables.flatMap((t) =>
    resolution.tables.find((e) => e.name === t)?.columns.filter((c) => c.primaryKey).map((c) => c.name.toLowerCase()) ?? []));
}

/** Lowercase with separators dropped: `tenantID`, `tenant_id` → `tenantid`. */
function foldName(name: string): string {
  return name.toLowerCase().replace(/[-_]/g, '');
}

/** Whether a parameter name names a tenant value: a tenant column's name in
 *  any case style, with or without its `id` suffix (`tenant`, `tenantID`,
 *  `org_id` for `tenant_id` / `org_id`). */
function namesTenant(parameter: string, tenantColumns: readonly string[]): boolean {
  const p = foldName(parameter);
  return tenantColumns.some((c) => {
    const f = foldName(c);
    return p === f || (f.endsWith('id') && p === f.slice(0, -2));
  });
}

/**
 * Whether a query deliberately walks every tenant: its function has no tenant
 * value in scope, and its WHERE picks rows by no value a caller supplies
 * (only ranges, `IS NULL`, constants). Unknown (the language records no
 * parameters) is not across tenants.
 */
function runsAcrossTenants(call: ResolvedQuery, tenantColumns: readonly string[]): boolean {
  if (!call.enclosingParameters || call.whereBindsCallerValue !== false) return false;
  return !call.enclosingParameters.some((p) => namesTenant(p, tenantColumns));
}

/** The statement's verb (`SELECT`, `UPDATE`, …): read from the text, else
 *  `SELECT` for a read that names none (`db.query.t.findFirst(…)`), else `Query`. */
function statementOf(call: ResolvedQuery): string {
  return /\b(SELECT|UPDATE|DELETE|INSERT)\b/i.exec(call.queryText)?.[1]?.toUpperCase() ?? (call.isWrite ? 'Query' : 'SELECT');
}

/** What a query's WHERE filters on, as the clause after the function's name:
 *  `filters only by a, b`; `filters on no column` when its parsed SQL has no
 *  column predicate; and, when no SQL was parsed (a builder query whose columns
 *  are not read), only what is known: it does not filter on the tenant column. */
function filtersOf(call: ResolvedQuery): string {
  const cols = call.sqlWhereColumns;
  if (cols === null || cols === undefined) return 'does not filter on the tenant column';
  return cols.length ? `filters only by ${cols.join(', ')}` : 'filters on no column';
}

/**
 * The critical finding's message: what the query picks rows by, and why that
 * reaches other tenants' rows. The fix (and when dismissing is right) is the
 * finding's resolution, which reaches the agent as its suggestion.
 *
 * @param call - The query.
 * @param tables - Its tenant-scoped tables.
 * @param column - The tenant column to filter on, as code.
 * @param byKey - Whether the WHERE pins a primary key.
 * @returns The message.
 */
function criticalMessage(call: ResolvedQuery, tables: readonly string[], column: string, byKey: boolean): string {
  const fn = describeFunctionLabel(call.enclosingFunction);
  const on = `${statementOf(call)} on ${tables.join(', ')}`;
  const verb = call.isWrite ? 'changes' : 'reads';
  const fromCaller = call.whereBindsCallerValue === true;
  const picked = byKey
    ? `${fn} picks the row by its key (${(call.sqlWhereColumns ?? []).join(', ')})${fromCaller ? ', a value its caller passes' : ''}`
    : `${fn} ${filtersOf(call)}${fromCaller ? ', values its caller passes' : ''}`;
  const reach = byKey
    ? `a caller holding another tenant's key ${verb} that tenant's row`
    : `it ${verb} the matching rows of every tenant`;
  return `${on} has no predicate on ${column}: ${picked}, so ${reach}.`;
}

/** The severe finding (not critical: no breach is proven) for a query that runs across every tenant: what was seen, and
 *  what to do whether it is deliberate or serves one tenant. */
function acrossTenantsFinding(call: ResolvedQuery, tables: readonly string[], column: string, symbol: string): Finding {
  const statement = statementOf(call);
  const fn = describeFunctionLabel(call.enclosingFunction);
  const filters = filtersOf(call);
  return {
    ruleId: 'missing-org-filter',
    severity: 'severe',
    message: `${statement} on ${tables.join(', ')} runs across every tenant: ${fn} has no tenant value and ${filters}. ` +
      'If this is deliberate maintenance or an export, that is expected; if it serves one tenant, pass the tenant in and filter on it.',
    file: call.file,
    line: call.line,
    column: call.column,
    symbol,
    resolution: {
      action: 'add-tenant-predicate',
      summary: `If ${fn} serves one tenant, take the tenant as a parameter and add ${column} to the WHERE on ${tables.join(', ')}. ` +
        'If it is meant to span every tenant (eviction, a sweep, an export), dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).',
      symbols: [...tables],
    },
  };
}

/**
 * A judge of whether a query pins a table's primary key to a value its function
 * only ever scanned from tenant-scoped reads (`SELECT id … WHERE tenant_id=$1`
 * into `id`, then `… WHERE id = $1`), so it can reach only that tenant's row.
 * A read counts as tenant-scoped when it has a tenant predicate, or is itself
 * such a lookup. A key returned by a call to a function that inserts into the
 * queried table with its tenant column set (`entry, err := r.base.CreateInTx(…)`
 * then `… WHERE id = $2` with `entry.ID`) is the new row's own key, so it
 * counts too, and so does a key scanned from a stored-function call that reads
 * no table but is given the tenant value (`SELECT make_row($1, $2)` with
 * `tenant, name`). A key from a parameter, a request, or any other assignment
 * still needs the tenant predicate.
 * @param calls Every resolved query of the run.
 * @param resolution The schema resolution (primary-key columns).
 * @param tenantScoped Whether a query carries a tenant predicate.
 * @param setsTenant Whether a raw INSERT sets the tenant column of the row it adds.
 * @param tenantColumns The tenant-column vocabulary, lowercased (`tenant_id`).
 * @returns The judge.
 */
function scopedKeyLookup(
  calls: readonly ResolvedQuery[],
  resolution: ResolutionFact,
  tenantScoped: (call: ResolvedQuery) => boolean,
  setsTenant: (insert: ResolvedQuery) => boolean,
  tenantColumns: readonly string[],
): (call: ResolvedQuery) => boolean {
  const byLine = new Map<string, ResolvedQuery>();
  for (const c of calls) byLine.set(`${c.file}#${c.enclosingFunction ?? ''}#${c.line}`, c);
  // Function name (last segment: `Base.CreateInTx` → `CreateInTx`) → the
  // tables its raw INSERTs add tenant-carrying rows to.
  const tenantInserts = new Map<string, Set<string>>();
  for (const c of calls) {
    if (!c.isRawInsert || !c.insertTable || !c.enclosingFunction || !setsTenant(c)) continue;
    const name = c.enclosingFunction.split('.').pop() ?? c.enclosingFunction;
    const tables = tenantInserts.get(name) ?? new Set<string>();
    tables.add(resolution.aliases[c.insertTable] ?? c.insertTable);
    tenantInserts.set(name, tables);
  }
  const createdScoped = (call: ResolvedQuery, line: number): boolean => {
    const callee = call.bindOriginCalls?.[line];
    const tables = callee ? tenantInserts.get(callee) : undefined;
    return !!tables && call.tables.some((t) => tables.has(resolution.aliases[t] ?? t));
  };
  const memo = new Map<ResolvedQuery, boolean>();
  const judge = (call: ResolvedQuery): boolean => {
    const known = memo.get(call);
    if (known !== undefined) return known;
    memo.set(call, false); // a cycle proves nothing
    const verdict = keyFromScopedReads(call);
    memo.set(call, verdict);
    return verdict;
  };
  const tenantValue = tenantValueNames(tenantColumns);
  // A stored-function call (`SELECT make_row($1, $2)`) reads no table; given
  // the tenant value, the row it returns belongs to that tenant.
  const tenantCall = (c: ResolvedQuery): boolean => c.tables.length === 0
    && (c.bindArgTexts ?? []).some((t) => tenantValue.has(normalizedName(t)));
  const scoped = (c: ResolvedQuery): boolean => tenantScoped(c) || tenantCall(c) || judge(c);
  const keyFromScopedReads = (call: ResolvedQuery): boolean => {
    if (!call.bindArgOrigins || !call.whereKeyPlaceholders?.length) return false;
    const keys = primaryKeyColumns(call.tables, resolution);
    return call.whereKeyPlaceholders.some(({ column, placeholder }) => {
      if (!keys.has(column)) return false;
      const origins = call.bindArgOrigins?.[placeholder - 1];
      return !!origins && origins.length > 0 && origins.every((line) => {
        const read = byLine.get(`${call.file}#${call.enclosingFunction ?? ''}#${line}`);
        if (call.bindOriginCalls?.[line] !== undefined) return createdScoped(call, line);
        return !!read && scoped(read);
      });
    });
  };
  return judge;
}

/** A bound value's name for matching against the tenant vocabulary: its last
 *  segment (`req.TenantID` → `tenantid`), lowercased, underscores dropped. */
function normalizedName(text: string): string {
  return (text.split('.').pop() ?? text).toLowerCase().replace(/_/g, '');
}

/** The value names that hold a tenant: each tenant column with and without its
 *  `id` suffix (`tenant_id` → `tenantid`, `tenant`). */
function tenantValueNames(tenantColumns: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const column of tenantColumns) {
    const name = column.toLowerCase().replace(/_/g, '');
    names.add(name);
    if (name.endsWith('id') && name.length > 2) names.add(name.slice(0, -2));
  }
  return names;
}

/**
 * The tenant column the query should filter on, as code: the first declared
 * column of the tables that is a tenant column (`\`tenant_id\``), or the
 * configured names when no table declares one.
 */
function tenantColumnOf(tables: readonly string[], resolution: ResolutionFact, tenantColumns: readonly string[]): string {
  const known = new Set(tenantColumns.map((c) => c.toLowerCase()));
  for (const name of tables) {
    const entry = resolution.tables.find((t) => t.name === name);
    const column = entry?.columns.find((c) => known.has(c.name.toLowerCase()));
    if (column) return `\`${column.name}\``;
  }
  return `the tenant column (${tenantColumns.slice(0, 3).join(' / ')})`;
}

const missingOrgFilter: RuleDefinition<MissingOrgFilterNeeds> = {
  id: 'missing-org-filter',
  analyzer: 'data-access-org-filter',
  needs: MISSING_ORG_FILTER_NEEDS,
  severity: 'critical',
  message: META['missing-org-filter'].message,
  docs: META['missing-org-filter'].docs,
  thresholds: META['missing-org-filter'].thresholds,
  samples: META['missing-org-filter'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];

    // Tier 3 (DDL discovery) comes from the corpus reduction of the schema facts
    // into `resolution`; Tiers 1–2 come from the config thresholds. The one
    // `buildOrgFilterTierSet` is shared with the applicability predicate, so
    // firing and applicability cannot drift to different tier sets (Spec 62 B),
    // and with the `unfiltered-query` read half (§69 Fix 4).
    const resolution = ctx.facts['resolution'];
    const tierSet = buildTierSet(ctx.thresholds, resolution);

    // The tenant-scoping column names this config treats as evidence (lowercased
    // by `buildOrgFilterTierSet`), matched against a raw-SQL INSERT column list.
    const tenantColumnSet = new Set(tierSet.tenantColumns);

    // The predicate detector runs on the SAME vocabulary as the tier set above
    // (`orgFilterColumns` from the thresholds) — one vocabulary, two consumers.
    // The producer bakes `call.hasOrganizationFilter` with the DEFAULT config
    // (no project config reaches a `process(file)` call), so trusting that field
    // would read a different vocabulary than the tier set and re-introduce the
    // §69 Fix-1 defect. Re-derive it here from `queryText` + the resolved
    // thresholds so predicate detection and table discovery can never drift.
    const predicateConfig = {
      orgFilterColumns: asStringArray(ctx.thresholds.orgFilterColumns),
      organizationPatterns: asStringArray(ctx.thresholds.organizationPatterns),
    };

    const tenantScoped = (call: ResolvedQuery): boolean =>
      hasSqlTenantPredicate(call, tenantColumnSet) || hasOrganizationFilter(call.queryText, predicateConfig);
    const setsTenant = (insert: ResolvedQuery): boolean =>
      insert.insertColumns === null || insert.insertColumns.some((c) => tenantColumnSet.has(c));
    const keyedByScopedRead = scopedKeyLookup(ctx.facts['data-access-calls'], resolution, tenantScoped, setsTenant, tierSet.tenantColumns);

    for (const call of ctx.facts['data-access-calls']) {
      // Resolve ORM schema-object identifiers to their declared SQL names
      // (`.from(sampleOwnership)` → `sample_ownership`) before the tier lookup,
      // so a query referencing a Drizzle schema object reaches the DDL-declared
      // resolution entry (and its Tier-3 tenancy) the identifier names.
      const tables = call.tables.map((t) => resolution.aliases[t] ?? t);
      if (tables.length === 0) continue;
      if (!tableRequiresOrgFilter(tables, tierSet)) continue;

      const isInsert = call.isRawInsert;

      // Spec 69 R3 — a `.where(and(...conditions))` predicate hides its elements
      // from `queryText`; read the resolved binding instead. An all-paths tenant
      // predicate quiets the rule (the isolation is unconditional); a some-paths
      // predicate fires, naming the branch where the guard is absent. The
      // predicate detector runs on the same `predicateConfig` vocabulary, so
      // resolution and discovery can never read two vocabularies (§69 Fix 1).
      const resolvedElements = call.resolvedWhere?.elements ?? [];
      const allPathsOrg = resolvedElements.some(
        (e) => e.allPaths && hasOrganizationFilter(e.text, predicateConfig),
      );
      const somePathsOrg = resolvedElements.filter(
        (e) => !e.allPaths && hasOrganizationFilter(e.text, predicateConfig),
      );

      // For a read/mutation the claim is "no organization/tenant *predicate*": a
      // query scoped by primary key still fires (scoped by id, not tenant). For a
      // raw-SQL row-adding statement (INSERT/REPLACE) there is no WHERE predicate
      // at all — the tenant column is a *value* in the column list — so the check
      // is "does the column list set the tenant column?", format-agnostic for Go
      // and TypeScript alike (Spec 68 §9). The ORM builder verb `.insert(t).values(...)`
      // is not raw SQL, so it stays on the predicate path, where
      // `hasOrganizationFilter` already detects `org_id:` value keys.
      // An INSERT answers two questions: does the target row carry its tenant
      // (only when the target table is tenant-scoped), and — for `INSERT …
      // SELECT` — are the rows it copies read under a tenant predicate (only
      // when a source table is tenant-scoped)? A target tenanted through a
      // foreign key has no tenant column to set.
      const target = call.insertTable ? (resolution.aliases[call.insertTable] ?? call.insertTable) : null;
      const sources = target === null ? [] : tables.filter((t) => t !== target);
      const targetFails = isInsert && (target === null || tableRequiresOrgFilter([target], tierSet))
        && !(call.insertColumns === null || call.insertColumns.some((c) => tenantColumnSet.has(c)));
      if (isInsert) {
        // `null` columns = positional INSERT (`INSERT INTO t VALUES (…)`): every
        // column is set, tenant included.
        const sourcesScoped = sources.length === 0 || !tableRequiresOrgFilter(sources, tierSet)
          || hasSqlTenantPredicate(call, tenantColumnSet);
        if (!targetFails && sourcesScoped) continue;
      } else if (hasSqlTenantPredicate(call, tenantColumnSet)
        || hasOrganizationFilter(call.queryText, predicateConfig)) {
        continue;
      } else if (!call.isWrite && (call.sqlSelectedColumns ?? []).some((c) => tenantColumnSet.has(c))) {
        // `SELECT tenant_id, … FROM t WHERE updated_at < …`: the read hands each
        // row's tenant to its caller — it walks every tenant knowingly (a sweep,
        // a per-tenant job queue), not a request read missing its scope.
        continue;
      } else if (allPathsOrg) {
        // The tenant predicate is present on every path (array initializer or an
        // unconditional push) — the isolation is unconditional, so no finding.
        continue;
      } else if (hasUniqueColumnFilter(call.queryText, uniqueColumnsForTables(tables, resolution), call.sqlWhereColumns)) {
        // A predicate bound to a UNIQUE / PRIMARY-KEY column returns at most one
        // row — the bootstrap-lookup shape (`eq(apiKey.prefix, …)`). Scoping by
        // tenant is structurally unnecessary here, so the rule stays quiet.
        continue;
      } else if (keyedByScopedRead(call)) {
        // `WHERE id = $1` with an id this function only ever scanned from a
        // tenant-filtered read: the lookup can only reach that tenant's row.
        continue;
      }

      const conditionalBranch = somePathsOrg.length > 0
        ? somePathsOrg.map((e) => e.branch ?? 'a conditional branch').join(' / ')
        : null;

      const symbol = `${call.enclosingFunction ?? 'top-level'}:${call.method}`;
      const column = tenantColumnOf(tables, resolution, tierSet.tenantColumns);
      if (!targetFails && !conditionalBranch && runsAcrossTenants(call, tierSet.tenantColumns)) {
        out.push(acrossTenantsFinding(call, tables, column, symbol));
        continue;
      }
      const byKey = (call.sqlWhereColumns ?? []).some((c) => primaryKeyColumns(tables, resolution).has(c));
      out.push({
        ruleId: 'missing-org-filter',
        severity: 'critical',
        message: targetFails
          ? `INSERT into ${tables.join(', ')} does not set ${column}, so the new row belongs to no tenant: ` +
            'tenant-scoped reads never see it and unscoped ones show it to everyone.'
          : conditionalBranch
            ? `${statementOf(call)} on ${tables.join(', ')} filters by ${column} only when ${conditionalBranch} is present; ` +
              `without it the query ${call.isWrite ? 'changes' : 'reads'} every tenant's rows.`
            : criticalMessage(call, tables, column, byKey),
        file: call.file,
        line: call.line,
        column: call.column,
        symbol,
        resolution: {
          action: targetFails ? 'add-tenant-column' : 'add-tenant-predicate',
          summary: targetFails
            ? `Add ${column} to the INSERT column list on ${tables.join(', ')} so the row is scoped to the current organization.`
            : conditionalBranch
              ? `Add ${column} to the WHERE predicate unconditionally on ${tables.join(', ')} — it is currently applied only when ${conditionalBranch} is present, so the query runs unscoped otherwise.`
              : `Add ${column} to the WHERE predicate on ${tables.join(', ')} so this query is scoped to the current organization${byKey ? ', not just by primary key' : ''}. ` +
                'If the query is meant to span every tenant (a cleanup sweep, a global limit), dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).',
          symbols: tables,
        },
      });
    }
    return out;
  },
};

/** The TypeScript data-access rules this slice migrates, in registry order. */
export const dataAccessRules: readonly RuleDefinition<DataAccessNeeds | MissingOrgFilterNeeds>[] = [
  complexQuery,
  unfilteredQuery,
  missingOrgFilter,
];

/** `sql-injection-risk`, which also reads Lua: its own array because its needs
 *  differ from `dataAccessRules`' (registry order: before them). */
export const sqlInjectionRules: readonly RuleDefinition<SqlInjectionNeeds>[] = [sqlInjectionRisk];

// ── loop-query ──────────────────────────────────────────────────────────────

/**
 * `loop-query` reads the `loop-queries` fact (a flat array of `LoopQueryFact`,
 * one per loop whose body issues a DB call) — not `data-access-calls`. It is
 * exported in a *separate* array from `dataAccessRules` because the two fact
 * kinds are distinct: the data-access slice context carries `data-access-calls`
 * + `resolution`, while this rule's context carries `loop-queries` alone.
 *
 * Detection is the producer's — `collectLoopQueryCandidates` in the analyzer,
 * shared with the legacy `checkLoopQueries` — so `analyze` is a pure projection
 * of the pre-computed anchor/symbol/depth, and parity holds by construction.
 */
const LOOP_QUERY_NEEDS = declareNeeds({
  typescript: { reads: ['loop-queries'] },
  go: { reads: ['loop-queries'] },
});
type LoopQueryNeeds = typeof LOOP_QUERY_NEEDS;

const loopQuery: RuleDefinition<LoopQueryNeeds> = {
  id: 'loop-query',
  analyzer: 'data-access',
  needs: LOOP_QUERY_NEEDS,
  severity: 'severe',
  message: META['loop-query'].message,
  docs: META['loop-query'].docs,
  thresholds: META['loop-query'].thresholds,
  samples: META['loop-query'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    for (const q of ctx.facts['loop-queries']) {
      const depthMsg = q.depth > 1 ? ` (nested ${q.depth} levels deep)` : '';
      const problem = q.reaches
        ? `Call inside loop${depthMsg} (loop at line ${q.loopLine}) runs a database query each pass: ` +
          `${q.reaches.through.join(' → ')}, query at ${basename(dirname(q.reaches.file))}/${basename(q.reaches.file)}:${q.reaches.line}. `
        : `Database query inside loop${depthMsg} (loop at line ${q.loopLine}). `;
      // A read whose arguments never change asks the same thing every pass:
      // the fix is to ask once, not to batch. A write still runs each pass.
      const sameEachPass = q.invariant === true && !q.writes;
      out.push({
        ruleId: 'loop-query',
        severity: 'severe',
        message: problem + (sameEachPass
          ? 'None of its arguments changes in the loop, so it fetches the same thing on every pass.'
          : 'It runs once per item, an N+1 round trip.'),
        suggestion: (sameEachPass
          ? `Call it once before the loop (line ${q.loopLine}), keep the result in a variable, and use that inside the loop.`
          : q.writes
            ? 'Write the rows in one statement after the loop: a multi-row INSERT (`VALUES (…), (…)`), or the driver\'s bulk copy.'
            : 'Read every row the loop needs in one query before it (`WHERE id = ANY($1)` / `IN (…)`, or a join), then look them up in memory.') +
          (sameEachPass
            ? ' If it must run every pass (its result changes while the loop runs), dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).'
            : ' If one query per item is deliberate (a bounded, concurrent per-item fetch), dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).'),
        file: q.file,
        line: q.line,
        column: q.column,
        symbol: q.symbol,
      });
    }
    return out;
  },
};

/** The loop-query rule this slice migrates (reads `loop-queries`). */
export const loopQueryRules: readonly RuleDefinition<LoopQueryNeeds>[] = [loopQuery];
