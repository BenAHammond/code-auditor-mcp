/**
 * Spec 68 §3.2 vertical slice — the phase runner: Parse → Process → Analyze.
 *
 * This is the in-process proof of the phase model for ONE fact kind
 * (`file-symbols`) and its SOLID rules. It is deliberately not the full §6
 * distributed runner (bounded work queue, parent/worker, index-backed facts);
 * that lands in §6. What this proves, once, is the contract the whole model
 * turns on:
 *
 *   - Parse produces a `ParsedFile` whose `ast` lives only here (it is freed
 *     after the processor runs and never crosses the Process→Analyze boundary).
 *   - Process runs the `file-symbols` producer per file and concatenates the
 *     fragments into the corpus-wide `file-symbols` fact.
 *   - Analyze hands that fact — and nothing else — to each SOLID rule, whose
 *     `analyze` is pure threshold comparison over plain data.
 *
 * §6 replaces the parse loop with fan-out and the `thresholds` literal with
 * resolved config; the three-phase ordering and the "rules read facts, never
 * ASTs" property are already fixed here.
 */

import { formatFor } from './formats.js';
import { parseOne, type InputFile } from './parseFile.js';
import { tailwindClassesFor } from './tailwindClasses.js';
import { analyzeRule } from './analyzeRule.js';
import type { Dialect, DynamicSqlFact, QuerySiteFact } from '../facts/sql.js';
import { fileProducerFor, CORPUS_PRODUCERS, PRODUCERS } from './producers.js';
import { formatsReading, type LanguageCoverageShape } from './languageCoverage.js';
import { solidRules } from './rules/solid.js';
import { dataAccessRules, loopQueryRules, sqlInjectionRules } from './rules/dataAccess.js';
import { schemaRules, dynamicSqlRules } from './rules/schema.js';
import { documentationRules } from './rules/documentation.js';
import { stylesRules } from './rules/styles.js';
import { dryRules } from './rules/dry.js';
import { securityRules } from './rules/security.js';
import { secretsRules } from './rules/secrets.js';
import { commandInjectionRules, securityDefectRules, unescapedHtmlRules } from './rules/securityDefects.js';
import { querySiteRules } from './rules/querySites.js';
import { reactRules } from './rules/react.js';
import { fileDocumentationRules } from './rules/fileDocumentation.js';
import type { FactShapes, FileFactKind, FactKind, ResolvedQuery, LoopQueryFact, SchemaDeclaration, SchemaObject, ResolutionFact, MigrationHistory, ThresholdValues, Finding, RuleDefinition } from './types.js';
import type { FileSymbols } from '../facts/symbols.js';
import type { ExportSymbolFact, ImportFact } from '../facts/imports.js';
import type { DeclarationDocFact, ExportedValueFact, FileHeaderFact } from '../facts/documentation.js';
import type { GoPackageBindingFact } from '../facts/packageBindings.js';
import type { SchemaUsageFact } from '../facts/schema.js';
import type { Format } from '../facts/format.js';
import type { StyleDeclarationsFile } from '../facts/styles.js';
import type { StringLiteralFact } from '../facts/literals.js';
import type { SecretCandidate, SecurityCandidate } from '../facts/security.js';
import type { ReactComponentScan } from '../facts/react.js';
import type { CodeBlockFact } from '../facts/codeBlocks.js';
import type { TypeDeclarationsFact, FunctionSignalFact, SwitchFact } from '../facts/shapes.js';
import type { VendorSurfaces } from '../languages/dataAccess/vendorSets.js';

/**
 * Parse → Process the shared body behind every per-file fact build: parse each
 * file (freeing its AST after the producer runs), run the `(kind, format)`
 * producer, and concatenate the fragments into the corpus fact. The single seam
 * behind `buildFileSymbols`, `buildDataAccessCalls`, `buildLoopQueries`,
 * `buildDynamicSql`, `buildSchemaUsage`, `buildDdlDeclarations`, and
 * `buildSchemaObjects` — each was the identical loop over a different fact kind
 * and return type, so the loop lives here and the callers name `kind` (the
 * return type is `FactShapes[K]`, resolved by `kind`). `sqlDialect` stays
 * `undefined` for kinds whose producers do not read SQL; `parseOne` treats an
 * explicit `undefined` as "no dialect" (identical to omitting the argument).
 */
async function buildFileFact<K extends FileFactKind>(
  files: readonly InputFile[],
  kind: K,
  sqlDialect?: Dialect | null,
  vendorSurfaces?: VendorSurfaces,
): Promise<FactShapes[K]> {
  const out = [] as unknown as FactShapes[K];
  for (const input of files) {
    const parsed = await parseOne(input, undefined, sqlDialect, vendorSurfaces);
    if (!parsed) continue;
    try {
      const producer = fileProducerFor(kind, parsed.format);
      if (producer) (out as unknown[]).push(...producer.process(parsed));
    } finally {
      parsed.ast?.dispose?.();
    }
  }
  return out;
}

/**
 * Parse → Process for the `file-symbols` fact. Returns the assembled corpus
 * fact (every symbol from every file, files' ASTs already freed).
 *
 * @param files - The input files to parse and process.
 * @returns The assembled `file-symbols` corpus fact.
 */
async function buildFileSymbols(files: readonly InputFile[]): Promise<FileSymbols[]> {
  return buildFileFact(files, 'file-symbols');
}

/**
 * Run one rule array over an assembled fact context and collect its findings.
 * Every `analyzeX` slice reduces to this single loop — the only per-slice
 * difference is which rules, facts, and formats are handed in — so the loop
 * lives here once instead of being duplicated across the ~19 analyze arms.
 *
 * @param rules - The rule array to run.
 * @param facts - The assembled fact context (declared `needs`, union-shaped).
 * @param formats - The format union the rules may read.
 * @param thresholds - The resolved thresholds (defaults to `{}`).
 * @param projectRoot - The optional project root threaded to rules that resolve
 *   project-local config (the secrets rules derive a file's test-program role).
 * @returns The rules' findings over the facts.
 */
async function analyzeWithRules(
  rules: readonly RuleDefinition<any>[],
  facts: Record<string, unknown>,
  formats: readonly Format[],
  thresholds: ThresholdValues,
  projectRoot?: string,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  for (const rule of rules) {
    findings.push(...(await analyzeRule(rule, { facts: scopedToRule(rule, facts), formats, thresholds, projectRoot } as never, { tailwindClasses: tailwindClassesFor(projectRoot) })));
  }
  return findings;
}

/**
 * The facts one rule sees, as the phase scopes them: items of a file fact
 * whose file's format the rule does not read are dropped (phaseModel's
 * scopeToFormats); corpus facts pass whole.
 */
function scopedToRule(rule: { readonly needs: { readonly languages: LanguageCoverageShape } }, facts: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(facts).map(([kind, value]) => {
    if (!Array.isArray(value) || !Object.prototype.hasOwnProperty.call(PRODUCERS, kind)) return [kind, value];
    const readable = new Set<Format>(formatsReading(rule.needs.languages, kind as FactKind));
    return [kind, value.filter((item: { file?: unknown }) => typeof item?.file !== 'string' || readable.has(formatFor(item.file)))];
  }));
}

/** Analyze the assembled `file-symbols` fact with the SOLID rules. The union
 *  context carries the §9 Go facts as `[]` and widens `formats` to include `go`
 *  so the Go arms (`interface-size`'s Go branch, `struct-size`, `function-size`,
 *  `switch-size`, `liskov-substitution`) reduce an empty fact in this TS-only
 *  slice rather than a missing one — they produce nothing because there are no
 *  Go files here. `resolution` supplies the class-declaration chain
 *  `solid/open-closed` walks (`isErrorSubclass`) for its `instanceof` guard.
 *
 *  @param symbols - The assembled `file-symbols` fact to analyze.
 *  @param resolution - The one resolution fact (`solid/open-closed` reads its
 *    `classes` for the extends-Error check).
 *  @param thresholds - The SOLID rule thresholds (defaults to `{}`).
 *  @returns The SOLID rules' findings over the fact.
 */
async function analyzeFileSymbols(symbols: FileSymbols[], resolution: ResolutionFact, thresholds: ThresholdValues = {}): Promise<Finding[]> {
  return analyzeWithRules(solidRules, {
    'file-symbols': symbols,
    'resolution': resolution,
    'type-declarations': [] as TypeDeclarationsFact[],
    'function-signals': [] as FunctionSignalFact[],
    'switches': [] as SwitchFact[],
  }, ['typescript', 'tsx', 'javascript', 'go'], thresholds);
}

/** The whole vertical slice: parse → file-symbols + resolution → SOLID rules →
 *  findings.
 *
 * @param files the input files to parse and analyze
 * @param thresholds the SOLID rule thresholds (defaults to `{}`)
 * @returns the SOLID rules' findings over the whole file set
 */
export async function runFileSymbolsSlice(files: readonly InputFile[], thresholds?: ThresholdValues): Promise<Finding[]> {
  const [symbols, resolution] = await Promise.all([
    buildFileSymbols(files),
    buildResolution(files),
  ]);
  return analyzeFileSymbols(symbols, resolution, thresholds);
}

// ── documentation slice (same fact, different rules) ─────────────────────────

/**
 * Analyze the assembled `file-symbols`, `exported-values` and
 * `declaration-docs` facts with the documentation rules.
 *
 * @param symbols - The assembled `file-symbols` fact to analyze.
 * @param thresholds - The documentation rule thresholds (defaults to `{}`).
 * @param exportedValues - The assembled `exported-values` fact (defaults to none).
 * @param declarationDocs - The assembled `declaration-docs` fact (defaults to none).
 * @param projectRoot - The project root, so exempt patterns match the path below it.
 * @returns The documentation rules' findings over the fact.
 */
async function analyzeDocumentation(
  symbols: FileSymbols[],
  thresholds: ThresholdValues = {},
  exportedValues: ExportedValueFact[] = [],
  declarationDocs: DeclarationDocFact[] = [],
  projectRoot?: string,
): Promise<Finding[]> {
  return analyzeWithRules(
    documentationRules,
    { 'file-symbols': symbols, 'exported-values': exportedValues, 'declaration-docs': declarationDocs },
    ['typescript', 'tsx', 'javascript', 'go'],
    thresholds,
    projectRoot,
  );
}

/**
 * The documentation slice: parse → file-symbols + exported-values + declaration-docs →
 * documentation rules → findings.
 *
 * @param files - The files to parse and analyze.
 * @param thresholds - The documentation rule thresholds.
 * @param projectRoot - The project root the files' paths sit under.
 * @returns The documentation rules' findings over the files.
 */
export async function runDocumentationSlice(files: readonly InputFile[], thresholds?: ThresholdValues, projectRoot?: string): Promise<Finding[]> {
  const [symbols, exportedValues, declarationDocs] = await Promise.all([
    buildFileSymbols(files),
    buildFileFact(files, 'exported-values'),
    buildFileFact(files, 'declaration-docs'),
  ]);
  return analyzeDocumentation(symbols, thresholds, exportedValues, declarationDocs, projectRoot);
}

// ── data-access-calls slice (the "repeat" for a second fact kind) ──────────

/**
 * Build one of the three receiver-consumer corpus facts (`data-access-calls`,
 * `loop-queries`, `schema-usage`). The three `buildX` arms shared the identical
 * six-parse → receiver-provenance → consumer-process shape, differing only in
 * the candidate fact kind and the producer key, so the loop lives here once and
 * the callers name the two kinds (the return type is `FactShapes[PK]`, resolved
 * by `producerKey`).
 */
async function buildReceiverConsumer<PK extends 'data-access-calls' | 'loop-queries' | 'schema-usage'>(
  files: readonly InputFile[],
  candidateKind: FileFactKind,
  producerKey: PK,
  sqlDialect: Dialect | null,
  vendorSurfaces?: VendorSurfaces,
): Promise<FactShapes[PK]> {
  const [candidates, within, imports, exports, goBindings, activity] = await Promise.all([
    buildFileFact(files, candidateKind, sqlDialect, vendorSurfaces),
    buildFileFact(files, 'within-file-provenance'),
    buildFileFact(files, 'import-specifiers'),
    buildFileFact(files, 'export-symbols'),
    buildFileFact(files, 'go-package-bindings'),
    buildFileFact(files, 'receiver-activity'),
  ]);
  const provenance = CORPUS_PRODUCERS['receiver-provenance'].process({
    'within-file-provenance': within,
    'import-specifiers': imports,
    'export-symbols': exports,
    'go-package-bindings': goBindings,
  });
  const producer = CORPUS_PRODUCERS[producerKey] as unknown as {
    process(facts: Record<string, unknown>, ctx?: { sqlDialect?: Dialect | null }): FactShapes[PK];
  };
  return producer.process(
    {
      [candidateKind]: candidates,
      'within-file-provenance': within,
      'receiver-provenance': provenance,
      'receiver-activity': activity,
      'go-package-bindings': goBindings,
      ...(producerKey === 'loop-queries' ? await loopCallFacts(files, sqlDialect, vendorSurfaces) : {}),
    },
    { sqlDialect },
  );
}

/** The facts `loop-queries` follows a loop's calls through (Go and TypeScript). */
async function loopCallFacts(files: readonly InputFile[], sqlDialect: Dialect | null, vendorSurfaces?: VendorSurfaces) {
  const [loopCalls, functions, queries, imports, exports] = await Promise.all([
    buildFileFact(files, 'loop-calls'),
    buildFileFact(files, 'function-index'),
    buildDataAccessCalls(files, sqlDialect, vendorSurfaces),
    buildFileFact(files, 'import-specifiers'),
    buildFileFact(files, 'export-symbols'),
  ]);
  return {
    'loop-calls': loopCalls, 'function-index': functions, 'data-access-calls': queries,
    'import-specifiers': imports, 'export-symbols': exports,
  };
}

/**
 * Parse → Process for the `data-access-calls` fact. Returns the assembled
 * corpus fact (every resolved DB call from every file, ASTs already freed).
 *
 * @param files - The input files to parse and process.
 * @param sqlDialect - The corpus's named dialect for SQL parsing, or null/undefined.
 * @param vendorSurfaces - The resolved vendor surfaces threaded into the producers.
 * @returns The assembled `data-access-calls` corpus fact.
 */
export async function buildDataAccessCalls(
  files: readonly InputFile[],
  sqlDialect?: Dialect | null,
  vendorSurfaces?: VendorSurfaces,
): Promise<ResolvedQuery[]> {
  return buildReceiverConsumer(files, 'data-access-calls-candidates', 'data-access-calls', sqlDialect ?? null, vendorSurfaces);
}

/** Analyze the assembled `data-access-calls` + `resolution` facts with the
 *  data-access rules. `missing-org-filter` reads the resolution for Tier 3 (DDL)
 *  tenancy; the other three rules ignore it (their `needs` declare only
 *  `data-access-calls`, and the union context carries both).
 *
 *  @param calls - The assembled `data-access-calls` fact to analyze.
 *  @param resolution - The one resolution fact (`missing-org-filter` reads it).
 *  @param thresholds - The data-access rule thresholds (defaults to `{}`).
 *  @returns The data-access rules' findings over the facts.
 */
async function analyzeDataAccessCalls(
  calls: ResolvedQuery[],
  resolution: ResolutionFact,
  thresholds: ThresholdValues = {},
): Promise<Finding[]> {
  return analyzeWithRules([...sqlInjectionRules, ...dataAccessRules], { 'data-access-calls': calls, 'resolution': resolution, 'lua-sql-calls': [] }, ['typescript', 'tsx', 'javascript', 'go'], thresholds);
}

/**
 * The data-access slice: parse → data-access-calls + resolution → rules → findings.
 *
 * @param files - The input files to parse and process.
 * @param thresholds - The data-access rule thresholds (defaults to `{}`).
 * @param sqlDialect - The corpus's named dialect (null means cannot-fire).
 * @param vendorSurfaces - The resolved vendor surfaces threaded into the producers.
 * @returns The data-access rules' findings over the assembled facts.
 */
export async function runDataAccessSlice(files: readonly InputFile[], thresholds?: ThresholdValues, sqlDialect?: Dialect | null, vendorSurfaces?: VendorSurfaces): Promise<Finding[]> {
  const [calls, resolution] = await Promise.all([
    buildDataAccessCalls(files, sqlDialect, vendorSurfaces),
    buildResolution(files, sqlDialect),
  ]);
  return analyzeDataAccessCalls(calls, resolution, thresholds);
}

// ── loop-queries slice (loop-queries → loop-query) ──────────────────────────

/**
 * Parse → Process for the `loop-queries` fact. Returns the assembled corpus
 * fact (every loop whose body issues a DB call, ASTs already freed). The fact
 * carries no cross-file structure — the `loop-query` rule reduces each element
 * in isolation, exactly as the legacy `checkLoopQueries` ran once per AST.
 *
 * @param files - The input files to parse and process.
 * @param sqlDialect - The corpus's named dialect (null means cannot-fire).
 * @param vendorSurfaces - The resolved vendor surfaces threaded into the producers.
 * @returns The assembled `loop-queries` corpus fact.
 */
async function buildLoopQueries(
  files: readonly InputFile[],
  sqlDialect?: Dialect | null,
  vendorSurfaces?: VendorSurfaces,
): Promise<LoopQueryFact[]> {
  return buildReceiverConsumer(files, 'loop-query-candidates', 'loop-queries', sqlDialect ?? null, vendorSurfaces);
}

/**
 * Analyze the assembled `loop-queries` fact with the loop-query rule.
 *
 * @param facts - The assembled `loop-queries` fact to analyze.
 * @param thresholds - The loop-query rule thresholds (defaults to `{}`).
 * @returns The loop-query rule's findings over the fact.
 */
async function analyzeLoopQueries(
  facts: LoopQueryFact[],
  thresholds: ThresholdValues = {},
): Promise<Finding[]> {
  return analyzeWithRules(loopQueryRules, { 'loop-queries': facts }, ['typescript', 'tsx', 'javascript'], thresholds);
}

/**
 * The loop-queries slice: parse → loop-queries → loop-query → findings.
 *
 * @param files - The input files to parse and process.
 * @param thresholds - The loop-query rule thresholds (defaults to `{}`).
 * @param sqlDialect - The corpus's named dialect (null means cannot-fire).
 * @param vendorSurfaces - The resolved vendor surfaces threaded into the producers.
 * @returns The loop-query rule's findings over the assembled facts.
 */
export async function runLoopQueriesSlice(
  files: readonly InputFile[],
  thresholds?: ThresholdValues,
  sqlDialect?: Dialect | null,
  vendorSurfaces?: VendorSurfaces,
): Promise<Finding[]> {
  const facts = await buildLoopQueries(files, sqlDialect, vendorSurfaces);
  return analyzeLoopQueries(facts, thresholds);
}

// ── dynamic-sql slice (dynamic-sql → dynamic-sql-construction) ──────────────

/**
 * Parse → Process for the `dynamic-sql` fact. Returns the assembled corpus
 * fact (every dangerous query/execute call site, ASTs already freed). The fact
 * carries no cross-file structure — the `dynamic-sql-construction` rule reduces
 * each element in isolation, exactly as the legacy `checkSQLInjection` ran once
 * per AST.
 *
 * @param files - The input files to parse and process.
 * @returns The assembled `dynamic-sql` corpus fact.
 */
async function buildDynamicSql(files: readonly InputFile[]): Promise<DynamicSqlFact[]> {
  return buildFileFact(files, 'dynamic-sql');
}

/**
 * Analyze the assembled `dynamic-sql` fact with the dynamic-sql-construction rule.
 *
 * @param facts - The assembled `dynamic-sql` fact to analyze.
 * @param thresholds - The dynamic-sql rule thresholds (defaults to `{}`).
 * @param goPackageBindings - Go package-scope declarations, which settle SQL
 *   built from a sibling file's constant (defaults to none).
 * @param exportSymbols - TypeScript exports, which settle a value an imported
 *   validator checks (defaults to none).
 * @returns The dynamic-sql-construction rule's findings over the fact.
 */
async function analyzeDynamicSql(
  facts: DynamicSqlFact[],
  thresholds: ThresholdValues = {},
  goPackageBindings: GoPackageBindingFact[] = [],
  exportSymbols: ExportSymbolFact[] = [],
): Promise<Finding[]> {
  const settled = CORPUS_PRODUCERS['ts-guard-settled-sql'].process({ 'dynamic-sql': facts, 'export-symbols': exportSymbols }, {});
  return analyzeWithRules(
    dynamicSqlRules,
    { 'dynamic-sql': facts, 'go-package-bindings': goPackageBindings, 'ts-guard-settled-sql': settled },
    ['typescript', 'tsx', 'javascript', 'go'],
    thresholds,
  );
}

/**
 * The dynamic-sql slice: parse → dynamic-sql (+ Go package bindings, which
 * settle SQL built from a sibling file's constant) → dynamic-sql-construction.
 *
 * @param files - The input files to parse and process.
 * @param thresholds - The dynamic-sql rule thresholds.
 * @returns The dynamic-sql-construction rule's findings.
 */
export async function runDynamicSqlSlice(files: readonly InputFile[], thresholds?: ThresholdValues): Promise<Finding[]> {
  const [facts, goBindings, exportSymbols] = await Promise.all([
    buildDynamicSql(files),
    buildFileFact(files, 'go-package-bindings'),
    buildFileFact(files, 'export-symbols'),
  ]);
  return analyzeDynamicSql(facts, thresholds, goBindings, exportSymbols);
}

// ── schema slice (the "repeat" for a corpus-consuming fact kind) ────────────

/**
 * Parse → Process for the `schema-usage` fact. Returns the assembled corpus
 * fact (every table reference from every file, ASTs already freed).
 *
 * @param files - The input files to parse and process.
 * @param sqlDialect - The corpus's named dialect for SQL parsing, or null/undefined.
 * @returns The assembled `schema-usage` corpus fact.
 */
export async function buildSchemaUsage(
  files: readonly InputFile[],
  sqlDialect?: Dialect | null,
): Promise<SchemaUsageFact[]> {
  return buildReceiverConsumer(files, 'schema-usage-candidates', 'schema-usage', sqlDialect ?? null);
}

/**
 * Parse → Process for the `ddl-declarations` fact (DDL in code and `.sql`
 * migration files). Returns the raw declarations both corpus processors
 * (`resolution`, `migration-history`) reduce — so the two derive from one
 * parse pass rather than re-parsing the same files twice.
 *
 * @param files - The input files to parse and process.
 * @param sqlDialect - The corpus's named dialect for SQL parsing, or null/undefined.
 * @returns The raw `ddl-declarations` the corpus processors reduce.
 */
async function buildDdlDeclarations(
  files: readonly InputFile[],
  sqlDialect?: Dialect | null,
): Promise<SchemaDeclaration[]> {
  return buildFileFact(files, 'ddl-declarations', sqlDialect);
}

/**
 * Parse → Process for the `schema-objects` fact (ORM `const <id> = pgTable(
 * 'name', …)` bindings). Returns the identifier → SQL-name bindings the
 * `resolution` corpus processor folds into its alias map.
 *
 * @param files - The input files to parse and process.
 * @returns The raw `schema-objects` the corpus processor reduces.
 */
async function buildSchemaObjects(files: readonly InputFile[]): Promise<SchemaObject[]> {
  return buildFileFact(files, 'schema-objects');
}

/**
 * Reduce the `ddl-declarations` + `schema-objects` + `file-symbols` facts
 * through the `resolution` corpus processor into the one resolution fact. The
 * JSON-schema half of the old catalog is config-driven (§10) and not reachable
 * from this simple runner, so it is dropped — this is the DDL-only slice of the
 * resolution, the config-free half the corpus processor consumes.
 *
 * @param files The input files to parse and process.
 * @param sqlDialect The corpus's named dialect (null means cannot-fire).
 * @returns The reduced resolution fact.
 */
export async function buildResolution(files: readonly InputFile[], sqlDialect?: Dialect | null): Promise<ResolutionFact> {
  const [declarations, objects, symbols] = await Promise.all([
    buildDdlDeclarations(files, sqlDialect),
    buildSchemaObjects(files),
    buildFileSymbols(files),
  ]);
  return CORPUS_PRODUCERS['resolution'].process({ 'ddl-declarations': declarations, 'schema-objects': objects, 'file-symbols': symbols });
}

/** Analyze the `schema-usage` + `resolution` + `migration-history` facts with
 *  the schema rules. `unknown-table` reads the resolution and migration-history
 *  to hand dropped tables to `stale-table-reference`; `table-naming-convention`
 *  reads `schema-usage` alone (its `needs` declares only that fact, and the
 *  union context carries all three).
 *
 *  @param usages - The assembled `schema-usage` fact to analyze.
 *  @param resolution - The one resolution fact (`unknown-table` reads it).
 *  @param migrationHistory - The cross-file drop provenance.
 *  @param thresholds - The schema rule thresholds (defaults to `{}`).
 *  @returns The schema rules' findings over the facts.
 */
async function analyzeSchemaRules(
  usages: SchemaUsageFact[],
  resolution: ResolutionFact,
  migrationHistory: MigrationHistory,
  thresholds: ThresholdValues = {},
): Promise<Finding[]> {
  return analyzeWithRules(schemaRules, { 'schema-usage': usages, 'resolution': resolution, 'migration-history': migrationHistory }, ['typescript', 'tsx', 'javascript'], thresholds);
}

/** The schema slice: parse → schema-usage + resolution + migration-history →
 *  schema rules → findings.
 *
 *  @param files - The input files to parse and process.
 *  @param thresholds - The schema rule thresholds (defaults to `{}`).
 *  @param sqlDialect - The corpus's named dialect (null means cannot-fire).
 *  @returns The schema rules' findings over the assembled facts.
 */
export async function runSchemaSlice(files: readonly InputFile[], thresholds?: ThresholdValues, sqlDialect?: Dialect | null): Promise<Finding[]> {
  const [usages, declarations, objects, symbols] = await Promise.all([
    buildSchemaUsage(files, sqlDialect),
    buildDdlDeclarations(files, sqlDialect),
    buildSchemaObjects(files),
    buildFileSymbols(files),
  ]);
  const resolution = CORPUS_PRODUCERS['resolution'].process({ 'ddl-declarations': declarations, 'schema-objects': objects, 'file-symbols': symbols });
  const migrationHistory = CORPUS_PRODUCERS['migration-history'].process({ 'ddl-declarations': declarations });
  return analyzeSchemaRules(usages, resolution, migrationHistory, thresholds);
}

// ── cross-domain lifecycle slice (same `schema-usage` fact, different rules) ─

// ── cross-language-entities slice (dependency-graph rules) ──────────────────

// ── schema-validator slice (same fact, different rules) ─────────────────────

// ── style-declarations slice (the eight style rules, undefined-class deferred) ──

/**
 * Parse → Process for the `style-declarations` fact. Returns the assembled
 * corpus fact (every declaration/token/class-usage from every CSS/SCSS/TS/JS
 * file, ASTs already freed). `projectRoot` threads through to the TS/JS producer
 * so Tailwind utility expansion resolves the project's theme tokens.
 *
 * @param files - The input files to parse and process.
 * @param projectRoot - The optional project root for Tailwind token resolution.
 * @returns The assembled `style-declarations` corpus fact.
 */
export async function buildStyleDeclarations(
  files: readonly InputFile[],
  projectRoot?: string,
): Promise<StyleDeclarationsFile[]> {
  const facts: StyleDeclarationsFile[] = [];
  for (const input of files) {
    const parsed = await parseOne(input, projectRoot);
    if (!parsed) continue;
    try {
      const producer = fileProducerFor('style-declarations', parsed.format);
      if (producer) facts.push(...producer.process(parsed));
    } finally {
      parsed.ast?.dispose?.();
    }
  }
  return facts;
}

/**
 * Analyze the assembled `style-declarations` fact with the styles rules.
 *
 * @param facts - The assembled `style-declarations` fact to analyze.
 * @param thresholds - The styles rule thresholds (defaults to `{}`).
 * @returns The styles rules' findings over the fact.
 */
async function analyzeStyles(
  facts: StyleDeclarationsFile[],
  thresholds: ThresholdValues = {},
): Promise<Finding[]> {
  // Spec 69 R4 — `styles/value-drift` reads the derived `color-values` fact, so
  // the slice runner reduces it from `style-declarations` through the corpus
  // producer (the same reduction `buildFacts` runs on the full phase path).
  const colorValues = CORPUS_PRODUCERS['color-values'].process({ 'style-declarations': facts });
  return analyzeWithRules(stylesRules, { 'style-declarations': facts, 'color-values': colorValues }, ['css', 'scss', 'typescript', 'tsx', 'javascript'], thresholds);
}

/**
 * The styles slice: parse → style-declarations → styles rules → findings.
 *
 * @param files - The input files to parse and process.
 * @param projectRoot - The optional project root for Tailwind token resolution.
 * @param thresholds - The styles rule thresholds (defaults to `{}`).
 * @returns The styles rules' findings over the assembled fact.
 */
export async function runStylesSlice(
  files: readonly InputFile[],
  projectRoot?: string,
  thresholds?: ThresholdValues,
): Promise<Finding[]> {
  const facts = await buildStyleDeclarations(files, projectRoot);
  return analyzeStyles(facts, thresholds);
}

// ── conventions slice (function-index + export-form + import-form → mined-conventions → 5 rules) ──

// ── dry slice (imports + string-literals + code-block → the five DRY rules) ──

/**
 * Parse → Process for the `imports` fact. Returns the assembled corpus fact
 * (every import statement from every file, ASTs already freed).
 *
 * @param files - The input files to parse and process.
 * @returns The assembled `imports` corpus fact.
 */
async function buildImports(files: readonly InputFile[]): Promise<ImportFact[]> {
  const facts: ImportFact[] = [];
  for (const input of files) {
    const parsed = await parseOne(input);
    if (!parsed) continue;
    try {
      const producer = fileProducerFor('imports', parsed.format);
      if (producer) facts.push(...producer.process(parsed) as ImportFact[]);
    } finally {
      parsed.ast?.dispose?.();
    }
  }
  return facts;
}

/**
 * Parse → Process for the `string-literals` fact. Returns the assembled corpus
 * fact (every string/template-string literal from every file, ASTs already freed).
 *
 * @param files - The input files to parse and process.
 * @returns The assembled `string-literals` corpus fact.
 */
async function buildStringLiterals(files: readonly InputFile[]): Promise<StringLiteralFact[]> {
  const facts: StringLiteralFact[] = [];
  for (const input of files) {
    const parsed = await parseOne(input);
    if (!parsed) continue;
    try {
      const producer = fileProducerFor('string-literals', parsed.format);
      if (producer) facts.push(...producer.process(parsed) as StringLiteralFact[]);
    } finally {
      parsed.ast?.dispose?.();
    }
  }
  return facts;
}

/**
 * Parse → Process for the `code-block` fact. Returns the assembled corpus fact
 * (every code block + shape fragment from every file, ASTs already freed). The
 * producer projects the raw blocks/fragments with no threshold and no dedup;
 * the three block rules re-apply `minLineThreshold`/`similarityThreshold`/
 * `minShapeNames`/`excludePatterns`/check-gates over this plain data.
 *
 * @param files - The input files to parse and process.
 * @returns The assembled `code-block` corpus fact.
 */
export async function buildCodeBlocks(files: readonly InputFile[]): Promise<CodeBlockFact[]> {
  const facts: CodeBlockFact[] = [];
  for (const input of files) {
    const parsed = await parseOne(input);
    if (!parsed) continue;
    try {
      const producer = fileProducerFor('code-block', parsed.format);
      if (producer) facts.push(...producer.process(parsed) as CodeBlockFact[]);
    } finally {
      parsed.ast?.dispose?.();
    }
  }
  return facts;
}

/**
 * Analyze the assembled `imports` + `string-literals` + `code-block` facts with
 * the six DRY rules. Each rule reads only the fact its `needs` declares; the
 * union context carries all four. The three block rules partition `code-block`
 * by file before their filter → dedupe → compare, because the legacy
 * `analyzeAST` ran once per file (a block in file A is never compared against a
 * block in file B). `diverging-clone` reads `clone-pair-history`, empty here
 * (the slice test has no index), so it emits nothing.
 *
 * @param imports - The assembled `imports` fact to analyze.
 * @param stringLiterals - The assembled `string-literals` fact to analyze.
 * @param codeBlocks - The assembled `code-block` fact to analyze.
 * @param thresholds - The DRY rule thresholds (defaults to `{}`).
 * @param projectRoot - The root `excludePatterns` are matched relative to.
 * @returns The DRY rules' findings over the facts.
 */
export async function analyzeDry(
  imports: ImportFact[],
  stringLiterals: StringLiteralFact[],
  codeBlocks: CodeBlockFact[],
  thresholds: ThresholdValues = {},
  projectRoot?: string,
): Promise<Finding[]> {
  return analyzeWithRules(dryRules, { 'imports': imports, 'string-literals': stringLiterals, 'code-block': codeBlocks, 'clone-pair-history': [] }, ['typescript', 'tsx', 'javascript'], thresholds, projectRoot);
}

/**
 * The dry slice: parse → imports + string-literals + code-block → DRY rules → findings.
 *
 * @param files - The input files to parse and process.
 * @param thresholds - The DRY rule thresholds (defaults to `{}`).
 * @returns The DRY rules' findings over the assembled facts.
 */
export async function runDrySlice(files: readonly InputFile[], thresholds?: ThresholdValues): Promise<Finding[]> {
  const [imports, stringLiterals, codeBlocks] = await Promise.all([
    buildImports(files),
    buildStringLiterals(files),
    buildCodeBlocks(files),
  ]);
  return analyzeDry(imports, stringLiterals, codeBlocks, thresholds);
}

// ── security slice (string-literals → hardcoded-connection) ─────────────────

/**
 * Analyze the assembled `string-literals` fact with the hardcoded-connection
 * rule. `hardcoded-secret` reads a different fact (`secret-candidates`) and is
 * served by `analyzeSecrets` below, not this slice.
 *
 * @param stringLiterals - The assembled `string-literals` fact to analyze.
 * @param thresholds - The security rule thresholds (defaults to `{}`).
 * @returns The hardcoded-connection rule's findings over the fact.
 */
async function analyzeSecurity(
  stringLiterals: StringLiteralFact[],
  thresholds: ThresholdValues = {},
): Promise<Finding[]> {
  return analyzeWithRules(securityRules, { 'string-literals': stringLiterals }, ['typescript', 'tsx', 'javascript'], thresholds);
}

/** The security slice: parse → string-literals → hardcoded-credential rules → findings. */
export async function runSecuritySlice(files: readonly InputFile[], thresholds?: ThresholdValues): Promise<Finding[]> {
  const stringLiterals = await buildStringLiterals(files);
  return analyzeSecurity(stringLiterals, thresholds);
}

// ── secret-candidates slice (secret-candidates → hardcoded-secret) ──────────

/**
 * Parse → Process for the `secret-candidates` fact. Returns the assembled corpus
 * fact (every credential-position string from every file, ASTs already freed).
 *
 * @param files - The input files to parse and process.
 * @returns The assembled `secret-candidates` corpus fact.
 */
export async function buildSecretCandidates(files: readonly InputFile[]): Promise<SecretCandidate[]> {
  const facts: SecretCandidate[] = [];
  for (const input of files) {
    const parsed = await parseOne(input);
    if (!parsed) continue;
    try {
      const producer = fileProducerFor('secret-candidates', parsed.format);
      if (producer) facts.push(...producer.process(parsed) as SecretCandidate[]);
    } finally {
      parsed.ast?.dispose?.();
    }
  }
  return facts;
}

/**
 * Analyze the assembled `secret-candidates` fact with the hardcoded-secret rule.
 *
 * @param candidates - The assembled `secret-candidates` fact to analyze.
 * @param literals - The `string-literals` fact, for value-first judgement.
 * @param thresholds - The hardcoded-secret rule thresholds (defaults to `{}`).
 * @param projectRoot - The optional project root the rule reads to derive each
 *   candidate file's test-program role (skips test files).
 * @returns The hardcoded-secret rule's findings over the fact.
 */
async function analyzeSecrets(
  candidates: SecretCandidate[],
  literals: StringLiteralFact[],
  thresholds: ThresholdValues = {},
  projectRoot?: string,
): Promise<Finding[]> {
  return analyzeWithRules(
    secretsRules,
    { 'secret-candidates': candidates, 'string-literals': literals },
    ['typescript', 'tsx', 'javascript', 'go'],
    thresholds,
    projectRoot,
  );
}

/** The hardcoded-secret slice: parse → secret-candidates + string-literals → findings. */
export async function runSecretsSlice(files: readonly InputFile[], thresholds?: ThresholdValues, projectRoot?: string): Promise<Finding[]> {
  const [candidates, literals] = await Promise.all([buildSecretCandidates(files), buildStringLiterals(files)]);
  return analyzeSecrets(candidates, literals, thresholds, projectRoot);
}

// ── silenced-checks slice (silenced-checks → silenced-check) ──────────────

// ── security-candidates slice (security-candidates → 3 defect rules) ────────

/**
 * Parse → Process for the `security-candidates` fact. Returns the assembled
 * corpus fact (every command-injection/dynamic-require/unescaped-html candidate
 * from every file, ASTs already freed).
 *
 * @param files - The input files to parse and process.
 * @returns The assembled `security-candidates` corpus fact.
 */
async function buildSecurityCandidates(files: readonly InputFile[]): Promise<SecurityCandidate[]> {
  const facts: SecurityCandidate[] = [];
  for (const input of files) {
    const parsed = await parseOne(input);
    if (!parsed) continue;
    try {
      const producer = fileProducerFor('security-candidates', parsed.format);
      if (producer) facts.push(...producer.process(parsed) as SecurityCandidate[]);
    } finally {
      parsed.ast?.dispose?.();
    }
  }
  return facts;
}

/**
 * Analyze the assembled `security-candidates` fact with the three defect rules.
 *
 * @param candidates - The assembled `security-candidates` fact to analyze.
 * @param thresholds - The security-defect rule thresholds (defaults to `{}`).
 * @returns The three defect rules' findings over the fact.
 */
async function analyzeSecurityDefects(
  candidates: SecurityCandidate[],
  thresholds: ThresholdValues = {},
): Promise<Finding[]> {
  // TypeScript only: no Go package surface to settle a command against.
  // The cross-file join needs other files; a single-file slice has none.
  const facts = { 'security-candidates': candidates, 'go-package-bindings': [], 'cross-file-html': [] };
  return analyzeWithRules([...commandInjectionRules, ...securityDefectRules, ...unescapedHtmlRules], facts, ['typescript', 'tsx', 'javascript'], thresholds);
}

/** The security-candidates slice: parse → security-candidates → defect rules → findings. */
export async function runSecurityDefectsSlice(files: readonly InputFile[], thresholds?: ThresholdValues): Promise<Finding[]> {
  const candidates = await buildSecurityCandidates(files);
  return analyzeSecurityDefects(candidates, thresholds);
}

// ── query-sites slice (query-sites → too-many-queries) ───────────────────────

/**
 * Parse → Process → Reduce for the `query-sites` fact (Spec 70 Item 4, step 3).
 * The legacy `query-sites` producer did two jobs — locate each DB-query site and
 * gate the file on DB context — with a second parse of the file's provenance.
 * The collapse splits them: `query-site-candidates` runs the location job
 * un-gated while the AST lives, and the `query-sites` corpus producer re-derives
 * each file's gate (`glob || dbProvenanced || dbActivity || hasSqlTag`) once the
 * `receiver-provenance` fixed point supplies the cross-file seed, then emits the
 * sites of the gated files. This helper builds the raw file facts + the fixed
 * point and reduces through the two corpus producers, so the returned fact is
 * byte-identical to the legacy gated extraction.
 *
 * @param files - The input files to parse and process.
 * @param sqlDialect - The corpus's named dialect for SQL parsing, or null/undefined.
 * @returns The assembled `query-sites` corpus fact.
 */
export async function buildQuerySites(files: readonly InputFile[], sqlDialect?: Dialect | null): Promise<QuerySiteFact[]> {
  const [candidates, within, imports, exports, goBindings, activity] = await Promise.all([
    buildFileFact(files, 'query-site-candidates'),
    buildFileFact(files, 'within-file-provenance'),
    buildFileFact(files, 'import-specifiers'),
    buildFileFact(files, 'export-symbols'),
    buildFileFact(files, 'go-package-bindings'),
    buildFileFact(files, 'receiver-activity'),
  ]);
  const provenance = CORPUS_PRODUCERS['receiver-provenance'].process({
    'within-file-provenance': within,
    'import-specifiers': imports,
    'export-symbols': exports,
    'go-package-bindings': goBindings,
  });
  return CORPUS_PRODUCERS['query-sites'].process(
    {
      'query-site-candidates': candidates,
      'within-file-provenance': within,
      'receiver-provenance': provenance,
      'receiver-activity': activity,
      'go-package-bindings': goBindings,
    },
    { sqlDialect: sqlDialect ?? null },
  );
}

/**
 * Analyze the assembled `query-sites` fact with the too-many-queries rule.
 *
 * @param facts - The assembled `query-sites` fact to analyze.
 * @param thresholds - The too-many-queries rule thresholds (defaults to `{}`).
 * @returns The too-many-queries rule's findings over the fact.
 */
async function analyzeQuerySites(
  facts: QuerySiteFact[],
  thresholds: ThresholdValues = {},
): Promise<Finding[]> {
  return analyzeWithRules(querySiteRules, { 'query-sites': facts }, ['typescript', 'tsx', 'javascript'], thresholds);
}

/** The query-sites slice: parse → query-sites → too-many-queries → findings. */
export async function runQuerySitesSlice(files: readonly InputFile[], thresholds?: ThresholdValues, sqlDialect?: Dialect | null): Promise<Finding[]> {
  const facts = await buildQuerySites(files, sqlDialect);
  return analyzeQuerySites(facts, thresholds);
}

// ── react-component slice (react-component → 7 react rules) ──────────────────

/**
 * Parse → Process for the `react-component` fact. Returns the assembled corpus
 * fact (one scan per file, each a full component universe: metadata, imports,
 * JSX elements, hooks, props, complexity), ASTs already freed.
 *
 * @param files - The input files to parse and process.
 * @returns The assembled `react-component` corpus fact.
 */
async function buildReactComponents(files: readonly InputFile[]): Promise<ReactComponentScan[]> {
  const facts: ReactComponentScan[] = [];
  for (const input of files) {
    const parsed = await parseOne(input);
    if (!parsed) continue;
    try {
      const producer = fileProducerFor('react-component', parsed.format);
      if (producer) facts.push(...producer.process(parsed) as ReactComponentScan[]);
    } finally {
      parsed.ast?.dispose?.();
    }
  }
  return facts;
}

/**
 * Analyze the assembled `react-component` fact with the seven react rules.
 *
 * @param facts - The assembled `react-component` fact to analyze.
 * @param thresholds - The react rule thresholds (defaults to `{}`).
 * @returns The react rules' findings over the fact.
 */
export async function analyzeReactComponents(
  facts: ReactComponentScan[],
  thresholds: ThresholdValues = {},
): Promise<Finding[]> {
  return analyzeWithRules(reactRules, { 'react-component': facts }, ['typescript', 'tsx', 'javascript'], thresholds);
}

/** The react slice: parse → react-component → react rules → findings. */
export async function runReactComponentsSlice(files: readonly InputFile[], thresholds?: ThresholdValues): Promise<Finding[]> {
  const facts = await buildReactComponents(files);
  return analyzeReactComponents(facts, thresholds);
}

// ── file-header slice (file-header → file-documentation) ─────────────────────

/**
 * Parse → Process for the `file-header` fact. Returns the assembled corpus
 * fact (one leading comment projection per file, ASTs already freed).
 *
 * @param files - The input files to parse and process.
 * @returns The assembled `file-header` corpus fact.
 */
async function buildFileHeaders(files: readonly InputFile[]): Promise<FileHeaderFact[]> {
  const facts: FileHeaderFact[] = [];
  for (const input of files) {
    const parsed = await parseOne(input);
    if (!parsed) continue;
    try {
      const producer = fileProducerFor('file-header', parsed.format);
      if (producer) facts.push(...producer.process(parsed) as FileHeaderFact[]);
    } finally {
      parsed.ast?.dispose?.();
    }
  }
  return facts;
}

/**
 * Analyze the assembled `file-header` fact with the file-documentation rule.
 *
 * @param facts - The assembled `file-header` fact to analyze.
 * @param thresholds - The file-documentation rule thresholds (defaults to `{}`).
 * @returns The file-documentation rule's findings over the fact.
 */
async function analyzeFileHeaders(
  facts: FileHeaderFact[],
  thresholds: ThresholdValues = {},
): Promise<Finding[]> {
  return analyzeWithRules(fileDocumentationRules, { 'file-header': facts }, ['typescript', 'tsx', 'javascript'], thresholds);
}

/** The file-header slice: parse → file-header → file-documentation → findings. */
export async function runFileHeadersSlice(files: readonly InputFile[], thresholds?: ThresholdValues): Promise<Finding[]> {
  const facts = await buildFileHeaders(files);
  return analyzeFileHeaders(facts, thresholds);
}

// ── schema-json slice (json-document → schema-validations → 17 rules) ────────
