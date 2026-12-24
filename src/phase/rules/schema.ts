/**
 * Spec 68 §3.2 — the schema rules that are pure over extracted facts.
 *
 * Two of the five `schema` rules are a clean reduction over facts the producers
 * already extract: `unknown-table` (schema-usage × resolution) and
 * `table-naming-convention` (schema-usage alone). Their violation logic is
 * re-homed verbatim from `UniversalSchemaAnalyzer`'s `checkMissingReferences`
 * and `checkNamingConventions` (in `codeAnalysis.ts`), which are pure functions
 * over a table-reference list and a known-table set — exactly the two facts, so
 * `analyze` never touches a tree, an adapter, or source text.
 *
 * The `needs` declarations here CORRECT the registry's placeholder entries,
 * which said `schema-code` for both: the analyzer walked *references* (usages),
 * not DDL declarations. `unknown-table` reads the known-table catalog too, so
 * it declares `resolution` — the §5 corpus fact — alongside `schema-usage`.
 * `unknown-table`'s registry entry also claimed `go`; the Node implementation
 * is TypeScript-shaped and cannot evaluate a Go AST, so this declaration omits
 * `'go'` and the rule reports the honest `notApplicable` on a Go corpus (§9).
 *
 * The pure helpers `isSystemTable` / `isTableValuedFunction` /
 * `getNearestTableSuggestions` are imported from `codeAnalysis.ts` — a Spec-34
 * helper module that, like `orgFilterTiers.ts`, survives §15 because it imports
 * no analyzer class and no pipeline.
 *
 * Not here, by design:
 *   - `too-many-queries` — walks function *bodies* to count raw `query(`/
 *     `execute(` call sites, a per-function signal `schema-usage` doesn't carry.
 *   - `reserved-word`: removed from `checkNamingConventions` too. It had no
 *     rule definition, and on the corpora it reported only ORM accessors
 *     (`prisma.user`), whose identifiers the ORM quotes.
 *
 * `dynamic-sql-construction` lives below in a *separate* array: it reads the
 * `dynamic-sql` fact (dangerous query/execute call sites), not `schema-usage`,
 * so its context carries `dynamic-sql` alone — the same producer-before-rule
 * split as `loop-query` next to `data-access`.
 */

import { declareNeeds } from '../languageCoverage.js';
import { scopeSurfaceByFile, settledBySiblingConstants } from '../../core/scopeSurface.js';
import type { RuleDefinition, Finding, ResolutionFact, MigrationHistory, ThresholdValues, AnalysisContext } from '../types.js';
import type { SchemaUsageFact } from '../../facts/schema.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { stripIdentifier } from '../../core/sqlIdentifiers.js';
import { isToolOwnedSource } from '../../core/toolTables.js';
import { DYNAMIC_SQL_SUGGESTION, dynamicSqlMessage, isSystemTable, isTableValuedFunction, getNearestTableSuggestions } from '../../core/schemaNames.js';

/** The shared declaration for the TS schema rules in this slice. */
const SCHEMA_USAGE_NEEDS = declareNeeds({
  typescript: { reads: ['schema-usage'] },
  go: { reads: ['schema-usage'] },
  lua: { unsupported: true },
});
type SchemaUsageNeeds = typeof SCHEMA_USAGE_NEEDS;

/** `table-naming-convention` also reads the catalog's dialect: under
 *  PostgreSQL an unquoted name is the table's lower-case fold. */
const TABLE_NAMING_NEEDS = declareNeeds({
  typescript: { reads: ['schema-usage', 'resolution'] },
  go: { reads: ['schema-usage', 'resolution'] },
  lua: { unsupported: true },
});
type TableNamingNeeds = typeof TABLE_NAMING_NEEDS;

/** `unknown-table` additionally reads the known-table catalog (§5) and the
 *  migration-history corpus fact (§5) so it can hand dropped tables to
 *  `stale-table-reference` instead of mislabeling them as never-existed. */
const UNKNOWN_TABLE_NEEDS = declareNeeds({
  typescript: { reads: ['schema-usage', 'resolution', 'migration-history'] },
  go: { reads: ['schema-usage', 'resolution', 'migration-history'] },
  lua: { unsupported: true },
});
type UnknownTableNeeds = typeof UNKNOWN_TABLE_NEEDS;

/** `stale-table-reference` additionally reads the migration-history corpus fact
 *  (§5) to distinguish "dropped in a migration" from "never existed". */
const STALE_TABLE_REFERENCE_NEEDS = declareNeeds({
  typescript: { reads: ['schema-usage', 'resolution', 'migration-history'] },
  go: { reads: ['schema-usage', 'resolution', 'migration-history'] },
  lua: { unsupported: true },
});
type StaleTableReferenceNeeds = typeof STALE_TABLE_REFERENCE_NEEDS;

/** Join a list of names as prose: "a", "a and b", "a, b and c". */
function joinEnglish(names: readonly string[]): string {
  if (names.length === 0) return '';
  if (names.length === 1) return names[0]!;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

const META = RULE_REGISTRY;

/** The known-table set from the corpus catalog (case-sensitive, as the old
 *  `collectAllTableNames` built it). */
/**
 * Whether the dialect matches this reference to a table name regardless of
 * letter case: PostgreSQL folds an unquoted name to lower case (so `PDP_Results`
 * is `pdp_results`), and SQLite compares table names case-insensitively.
 * @param u - A table reference.
 * @param dialect - The corpus's named dialect, or null when unknown.
 * @returns True when case does not distinguish the name.
 */
function matchesCaseInsensitively(u: SchemaUsageFact, dialect: ResolutionFact['dialect']): boolean {
  return dialect === 'sqlite' || (dialect === 'postgresql' && !u.quoted);
}

function knownTableSet(catalog: ResolutionFact): Set<string> {
  const names = new Set<string>();
  for (const t of catalog.tables) names.add(t.name);
  return names;
}

/** A usage is a candidate when it is a real table reference, not a fluent
 *  query-builder selector, a system/table-valued function, or a host-language
 *  template substitution. The `${…}` form is a table name filled in at
 *  query-composition time (`FROM "${this.tableName}"`), not a literal name the
 *  catalog can resolve — the same carve-out `table-naming-convention` already
 *  draws, so a dynamic table name is not misreported as unknown/stale. */
function isRealTableRef(u: SchemaUsageFact): boolean {
  return u.origin !== 'query-builder'
    && !isSystemTable(u.tableName)
    && !isTableValuedFunction(u.tableName)
    && !u.tableName.includes('${');
}

/**
 * The shared unknown-reference set + fail-open guard that BOTH `unknown-table`
 * and `stale-table-reference` compute identically, so a reference lands in
 * exactly one rule: dropped tables partition to `stale-table-reference`, the
 * rest to `unknown-table`. The guard (R2.4) is the legacy fail-open — at 0
 * known tables, or an unknown:known ratio above 10, the catalog is not
 * trustworthy enough to flag individual references, so neither rule fires.
 */
function unknownRefs(
  usages: readonly SchemaUsageFact[],
  catalog: ResolutionFact,
): { refs: SchemaUsageFact[]; knownCount: number; failOpen: boolean } {
  const known = knownTableSet(catalog);
  // Symmetric scoping (#408): a file excluded from schema *declaration* is
  // excluded from schema *reference*. Both directions now rest on one decision —
  // `excludePaths` — so a test file is either out of both (never read) or in
  // both (its DDL declares, its references resolve). No rule-level test filter.
  // A reference qualified by a schema no DDL in the corpus creates tables in
  // (`warehouse.events` beside migrations that only build `public`) points into
  // a catalog the corpus does not describe: neither known nor unknown here.
  const declaredSchemas = new Set(catalog.schemas ?? []);
  const inCatalogScope = (u: SchemaUsageFact): boolean =>
    !u.schemaName || declaredSchemas.has(stripIdentifier(u.schemaName).toLowerCase());
  const knownFolded = new Set([...known].map((n) => n.toLowerCase()));
  const resolves = (u: SchemaUsageFact): boolean =>
    known.has(u.tableName) || (matchesCaseInsensitively(u, catalog.dialect) && knownFolded.has(u.tableName.toLowerCase()));
  const refs = usages.filter(
    (u) => isRealTableRef(u) && inCatalogScope(u) && !resolves(u),
  );
  // The guard counts only tables the project's own DDL or schema declares. A
  // tool-owned table (`_prisma_migrations` because `prisma` is a dependency)
  // says the tool exists, not what the application's schema is: a catalog of
  // tool tables alone is no catalog, and must not disarm the fail-open.
  const knownCount = new Set(catalog.tables.filter((t) => !isToolOwnedSource(t.source)).map((t) => t.name)).size;
  const failOpen = knownCount === 0 || refs.length / Math.max(knownCount, 1) > 10;
  return { refs, knownCount, failOpen };
}

// ── unknown-table ───────────────────────────────────────────────────────────

/**
 * Withhold a catalog verdict on a scoped (changed/files/git) run. "No migration
 * creates this table" is an absence across the whole repository, and a scoped
 * run parses only the files in scope, so its catalog holds only their DDL: a
 * table created by an unlisted migration reads unknown. Each withheld finding
 * becomes a non-gating `partial-table-catalog` diagnostic saying so. A
 * whole-repository run returns the findings unchanged.
 * @param found The rule's findings.
 * @param ctx The rule's context: whether the run is scoped, and the diagnostic channel.
 * @returns The findings, or none on a scoped run.
 */
function withholdOnScopedCatalog(
  found: Finding[],
  ctx: Pick<AnalysisContext<UnknownTableNeeds>, 'scoped' | 'emitDiagnostic'>,
): Finding[] {
  if (!ctx.scoped) return found;
  for (const f of found) {
    ctx.emitDiagnostic?.({
      analyzerName: 'schema',
      kind: 'partial-table-catalog',
      message: `${f.ruleId}: '${f.symbol}' is not in this run's table catalog, but this was a scoped run that read only the files in scope, so a migration outside the scope may create it. Whether the table exists was not established. Run a full audit to decide.`,
      file: f.file,
      line: f.line ?? 1,
    });
  }
  return [];
}

/**
 * Say why the catalog rules abstain when the dialect is undetermined. Without a
 * dialect no migration is read, so the catalog is empty and the fail-open
 * guard silences unknown-table and stale-table-reference: one diagnostic
 * names the detection's reason and the setting that settles it.
 * @param refs The table references the catalog could not resolve.
 * @param ctx The rule's context: the resolution fact and the diagnostic channel.
 */
function reportUndeterminedDialect(
  refs: readonly SchemaUsageFact[],
  ctx: Pick<AnalysisContext<UnknownTableNeeds>, 'facts' | 'emitDiagnostic'>,
): void {
  const reason = ctx.facts['resolution'].dialectReason;
  if (!reason || refs.length === 0) return;
  ctx.emitDiagnostic?.({
    analyzerName: 'schema',
    kind: 'cannot-fire',
    message: `unknown-table, stale-table-reference: ${reason}, so no migration was read and the table catalog is empty; `
      + `${refs.length} table reference${refs.length === 1 ? ' was' : 's were'} not checked. `
      + 'Set `databaseType` (postgresql, mysql or sqlite) in .codeauditor.json to name the dialect the migrations are written in.',
    file: refs[0].filePath,
    line: refs[0].line ?? 1,
  });
}

const unknownTable: RuleDefinition<UnknownTableNeeds> = {
  id: 'unknown-table',
  analyzer: 'schema',
  needs: UNKNOWN_TABLE_NEEDS,
  severity: 'critical',
  message: META['unknown-table'].message,
  docs: META['unknown-table'].docs,
  thresholds: META['unknown-table'].thresholds,
  samples: META['unknown-table'].samples,
  analyze(ctx): Finding[] {
    const known = knownTableSet(ctx.facts['resolution']);
    const { refs, failOpen } = unknownRefs(ctx.facts['schema-usage'], ctx.facts['resolution']);

    // R2.4 fail-open: at 0 known tables, or an unknown:known ratio above 10,
    // the catalog is not trustworthy enough to flag individual references.
    if (failOpen) {
      reportUndeterminedDialect(refs, ctx);
      return [];
    }

    // Dropped tables are `stale-table-reference`'s, not this rule's: the two
    // rules partition the unknown set by the migration-history provenance.
    const dropped = ctx.facts['migration-history'].dropped;

    const out: Finding[] = [];
    for (const ref of refs) {
      if (dropped[ref.tableName]) continue;
      const suggestions = getNearestTableSuggestions(ref.tableName, known, 2);
      const suggestionNames = suggestions.map((s) => s.replace(/^'|'$/g, ''));
      const message = suggestions.length > 0
        ? `Reference to unknown table '${ref.tableName}' (${ref.usageType}). Did you mean: ${suggestions.join(', ')}?`
        : `Reference to unknown table '${ref.tableName}' (${ref.usageType})`;
      out.push({
        ruleId: 'unknown-table',
        severity: 'critical',
        message,
        file: ref.filePath,
        line: ref.line,
        column: ref.column,
        symbol: ref.tableName,
        resolution: {
          action: suggestionNames.length > 0 ? 'use-known-table' : 'register-or-fix-table',
          summary: suggestionNames.length > 0
            ? `Rename the table reference '${ref.tableName}' to the nearest known table: ${suggestions.join(', ')}.`
            : `No migration or schema file in the audit creates '${ref.tableName}'. Add the migration that creates it; ` +
              `if another system creates it (a warehouse, another service), list it in \`schema.knownTables\` in .codeauditor.json; ` +
              'otherwise fix the reference to a table that exists.',
          symbols: suggestionNames.length > 0 ? suggestionNames : [ref.tableName],
          files: [ref.filePath],
          lines: ref.line != null ? [ref.line] : undefined,
        },
      });
    }
    return withholdOnScopedCatalog(out, ctx);
  },
};

// ── table-naming-convention ─────────────────────────────────────────────────

const tableNamingConvention: RuleDefinition<TableNamingNeeds> = {
  id: 'table-naming-convention',
  analyzer: 'schema',
  needs: TABLE_NAMING_NEEDS,
  severity: 'high',
  message: META['table-naming-convention'].message,
  docs: META['table-naming-convention'].docs,
  thresholds: META['table-naming-convention'].thresholds,
  samples: META['table-naming-convention'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    const dialect = ctx.facts['resolution'].dialect;

    for (const ref of ctx.facts['schema-usage']) {
      // Fluent-builder references carry a dynamic table string; naming
      // conformance is a property of the schema, not the call.
      if (ref.origin === 'query-builder') continue;
      // A `${…}` template substitution is a host-language table name filled in
      // at query-composition time (`FROM "${this.tableName}"`), not a literal
      // name. The producer reports it accurately; naming conformance is a
      // property of the schema, not the substitution — same carve-out rationale
      // as `query-builder` origin above.
      if (ref.tableName.includes('${')) continue;
      // The rule judges names the code writes. A reference resolved from an ORM
      // identifier (`prisma.user` → model table `User`) wrote `user`: the
      // table's name is the schema's, decided where the model is declared, and
      // a call site cannot rename it.
      if (ref.writtenAs) continue;
      // PostgreSQL folds an unquoted name to lower case: `FROM PDP_Results`
      // reads the table `pdp_results`, so the spelling names no table that
      // breaks the convention.
      if (dialect === 'postgresql' && !ref.quoted) continue;

      // Snake case is the word separator, not the letter case: UPPER_SNAKE is
      // the normal form in databases that fold unquoted names to upper case
      // (Snowflake, Oracle, Db2).
      const isSnakeCase = /^(?:[a-z][a-z0-9_]*|[A-Z][A-Z0-9_]*)$/.test(ref.tableName);
      const isTableSuffix = ref.tableName.endsWith('Table');
      if (isSnakeCase || isTableSuffix) continue;

      out.push({
        ruleId: 'table-naming-convention',
        severity: 'high',
        message: `Table name '${ref.tableName}' should use snake_case convention`,
        suggestion:
          `Rename the table to snake_case (\`${ref.tableName.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s-]+/g, '_').toLowerCase()}\`) in a migration, and update every query that names it. ` +
          `If the name is fixed by something outside this project (a vendor schema, an existing database you do not own), keep it and dismiss this finding with that reason (\`code-audit dismiss <fingerprint> --reason "…"\`).`,
        file: ref.filePath,
        line: ref.line,
        column: ref.column,
        symbol: ref.tableName,
      });
    }
    return out;
  },
};

// ── stale-table-reference ────────────────────────────────────────────────────

/**
 * `stale-table-reference` reads the `migration-history` corpus fact (§5) — the
 * drop-provenance map built by the shared `buildDropProvenance` the legacy
 * schema reducer called — alongside `schema-usage` + `resolution`. It is the
 * partition of the unknown-reference set that `unknown-table` hands off: a
 * reference whose table a migration dropped is a stale code reference (the
 * message names the dropping migration and the tables it introduced as
 * evidence, not proof, of a successor), not a typo.
 *
 * Parity holds by construction: `buildDropProvenance` is the identical pure
 * function the legacy reducer ran, and the message/resolution here are the
 * verbatim emission from `UniversalSchemaAnalyzer` (pipelineAdapters.ts).
 */
const staleTableReference: RuleDefinition<StaleTableReferenceNeeds> = {
  id: 'stale-table-reference',
  analyzer: 'schema',
  needs: STALE_TABLE_REFERENCE_NEEDS,
  severity: 'critical',
  message: META['stale-table-reference'].message,
  docs: META['stale-table-reference'].docs,
  thresholds: META['stale-table-reference'].thresholds,
  samples: META['stale-table-reference'].samples,
  analyze(ctx): Finding[] {
    const dropped = ctx.facts['migration-history'].dropped;
    const { refs, failOpen } = unknownRefs(ctx.facts['schema-usage'], ctx.facts['resolution']);
    if (failOpen) return [];

    const out: Finding[] = [];
    for (const ref of refs) {
      const drop = dropped[ref.tableName];
      if (!drop) continue;

      const migrationName = drop.migrationFile.split('/').pop() ?? drop.migrationFile;
      const created = [...drop.createdInSameMigration];
      const message = created.length > 0
        ? `${ref.tableName} was dropped in ${migrationName}; that migration creates ${joinEnglish(created)}.`
        : `${ref.tableName} was dropped in ${migrationName} and was not recreated.`;
      out.push({
        ruleId: 'stale-table-reference',
        severity: 'critical',
        message,
        file: ref.filePath,
        line: ref.line,
        column: ref.column,
        symbol: ref.tableName,
        resolution: {
          action: 'update-stale-reference',
          // `created` are evidence the migration replaced the dropped table, not
          // proof of a drop-in successor — the summary names them as context and
          // leaves update-vs-remove to the reviewer.
          summary: created.length > 0
            ? `The table '${ref.tableName}' was dropped in ${migrationName}. That migration introduces ${joinEnglish(created)} — review this reference and update or remove it.`
            : `The table '${ref.tableName}' was dropped in ${migrationName} and was not recreated — update or remove this reference.`,
          symbols: created.length > 0 ? created : [ref.tableName],
          files: [ref.filePath],
          lines: ref.line != null ? [ref.line] : undefined,
        },
      });
    }
    return withholdOnScopedCatalog(out, ctx);
  },
};

/** The three TypeScript schema rules this slice migrates, in registry order. */
export const schemaRules: readonly RuleDefinition<
  TableNamingNeeds | UnknownTableNeeds | StaleTableReferenceNeeds
>[] = [unknownTable, tableNamingConvention, staleTableReference];

// ── dynamic-sql-construction ────────────────────────────────────────────────

/**
 * `dynamic-sql-construction` reads the `dynamic-sql` fact (a flat array of
 * `DynamicSqlFact`, one per dangerous query/execute call site) — not
 * `schema-usage`. It is exported in a *separate* array from `schemaRules`
 * because the two fact kinds are distinct: the schema slice context carries
 * `schema-usage` + `resolution`, while this rule's context carries
 * `dynamic-sql` alone.
 *
 * Detection is the producer's — `collectDynamicSqlCandidates` in `codeAnalysis.ts`,
 * shared with the legacy `checkSQLInjection` — so `analyze` is a pure projection
 * of the pre-computed anchor/enclosingFn/symbol, and parity holds by construction.
 */
const DYNAMIC_SQL_NEEDS = declareNeeds({
  // ts-guard-settled-sql: the sites whose values an imported validator checks.
  typescript: { reads: ['dynamic-sql', 'ts-guard-settled-sql'] },
  // go-package-bindings settles SQL built from a sibling file's constant.
  go: { reads: ['dynamic-sql', 'go-package-bindings'] },
  lua: { unsupported: true },
});
type DynamicSqlNeeds = typeof DYNAMIC_SQL_NEEDS;

const dynamicSqlConstruction: RuleDefinition<DynamicSqlNeeds> = {
  id: 'dynamic-sql-construction',
  analyzer: 'schema',
  needs: DYNAMIC_SQL_NEEDS,
  severity: 'critical',
  message: META['dynamic-sql-construction'].message,
  docs: META['dynamic-sql-construction'].docs,
  thresholds: META['dynamic-sql-construction'].thresholds,
  samples: META['dynamic-sql-construction'].samples,
  analyze(ctx): Finding[] {
    const surfaceByFile = scopeSurfaceByFile(ctx.facts['go-package-bindings']);
    const byGuard = new Set(ctx.facts['ts-guard-settled-sql'].map((s) => `${s.file}:${s.line}:${s.column}`));
    return ctx.facts['dynamic-sql']
      .filter((c) => !settledBySiblingConstants(c.file, c.siblingConstants ?? [], surfaceByFile)
        && !byGuard.has(`${c.file}:${c.line}:${c.column}`))
      .map((c) => ({
        ruleId: 'dynamic-sql-construction',
        severity: 'critical',
        message: dynamicSqlMessage({
          enclosingFn: c.enclosingFn,
          unproven: (c.unproven ?? [])
            .filter((u) => !settledBySiblingConstants(c.file, u.given ?? [], surfaceByFile))
            .map((u) => u.text),
        }),
        suggestion: DYNAMIC_SQL_SUGGESTION,
        file: c.file,
        line: c.line,
        column: c.column,
        symbol: c.symbol,
      }));
  },
};

/** The dynamic-sql-construction rule this slice migrates (reads `dynamic-sql`). */
export const dynamicSqlRules: readonly RuleDefinition<DynamicSqlNeeds>[] = [dynamicSqlConstruction];
