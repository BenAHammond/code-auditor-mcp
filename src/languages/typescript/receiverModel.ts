/**
 * Moved from phase/receiverConsumers.ts.
 */
import { TS_HANDLE_CATALOG } from './tsEcosystem.js';
import type { ProvenanceEvidence } from '../provenance/provenance.js';
import { classifyRootIdentifier, type RootResolutionEnv } from '../../core/provenance/rootClassification.js';
import { identifyHandle, type HandleVerdict } from '../provenance/handleIdentification.js';
import { extractTableNames } from '../sql/sqlAst.js';
import { matchesAnyGlob } from '../../utils/globMatch.js';
import { FileReceiverEnv, rehydrateReceiverActivity, FoldOptions, FoldResult, FileRootEnv, NonDbProof, DbContextEvidence, HandleIdentity, dialectForEvidence, resolveSiteDialectFromReceiver, classifyBuildProvenance, type ReceiverModel } from '../provenance/receiverModel.js';

/**
 * TypeScript's model: bindings are per file, so the seed, the activity's R3
 * sites and its function wrappers fold into the provenanced set.
 * @param opts - The file and the run's rehydrated extracts, seeds and activity.
 * @returns The file's receiver environment.
 */
export function foldTsReceiverEnvironment(opts: FoldOptions): FoldResult {
  const { file, fileScopedExtracts, seeds, activityByFile, sqlDialect, declaredTypePackages } = opts;
  const extract = fileScopedExtracts.get(file);
  const activity = rehydrateReceiverActivity(activityByFile.get(file));
  return {
    language: 'typescript',
    catalog: TS_HANDLE_CATALOG,
    dbProvenanced: extract
      ? classifyBuildProvenance(extract, seeds.get(file) ?? new Map(), activity.bindings, activity.r3Sites, sqlDialect, { declaredTypePackages, catalog: TS_HANDLE_CATALOG })
      : new Map<string, ProvenanceEvidence>(),
    bindings: activity.bindings,
    bindingsByScope: activity.bindingsByScope,
    packageEnv: undefined,
    interfaceFields: extract?.interfaceFields,
  };
}

/**
 * Whether a TypeScript file is in database context: a gate glob, provenance,
 * proven database activity, or an SQL tag.
 * @param file - The file.
 * @param hasSqlTag - Whether the site carries an SQL tag.
 * @param evidence - The run's database-context evidence.
 * @returns True when the file's queries are judged.
 */
export function tsPassesDbContext(file: string, hasSqlTag: boolean, evidence: DbContextEvidence): boolean {
  const { dbProvenanced, interfaceFields, activityByFile, declaredTypePackages, proof, fileGateGlobs } = evidence;
  const activity = rehydrateReceiverActivity(activityByFile.get(file));
  const dbActivity = provenDbActivity(file, activity.dbActivity, { bindings: activity.bindings, dbProvenanced, interfaceFields }, declaredTypePackages, proof);
  return passesFileGateRehydrated(file, hasSqlTag, dbProvenanced as Map<string, ProvenanceEvidence>, dbActivity, fileGateGlobs);
}

/**
 * The file-scoped model's verdict: an identifier or member call whose root is
 * provenanced or type-annotated in the file's own bindings.
 * @param id - The call site's identity.
 * @param env - The file's receiver environment.
 * @returns Whether its receiver is a database handle, or null when not judged.
 */
export function fileScopedHandleVerdict(id: HandleIdentity, env: FileReceiverEnv): HandleVerdict | null {
  const { dbProvenanced, bindings, bindingsByScope, sqlDialect, interfaceFields, declaredTypePackages, resolveImport, resolveHeritageField } = env;
  // One branch runs per call, so the env (which classification may annotate) is not shared.
  const resolutionEnv: RootResolutionEnv = { catalog: env.catalog, provenance: dbProvenanced, bindings, bindingsByScope, interfaceFields, declaredTypePackages, resolveImport, resolveHeritageField };
  if (id.calleeType === 'identifier') {
    const name = id.name;
    if (!name) return null;
    const binding = bindings.get(name);
    const isProvenanced = dbProvenanced.has(name);
    const isTypeAnnotated =
      !!binding &&
      (binding.kind === 'variable' || binding.kind === 'field' || binding.kind === 'parameter') &&
      !!binding.typeText;
    if (!isProvenanced && !isTypeAnnotated) return null;
    const dialect = dialectForEvidence(dbProvenanced.get(name)) ?? sqlDialect ?? null;
    return identifyHandle(
      {
        format: 'typescript',
        root: name,
        receiver: name,
        method: name,
        sqlArgument: id.sqlArg,
        thisField: false,
        scope: id.scope,
      },
      {
        imports: new Map(),
        typeAnnotations: new Map(),
        bindings: new Map(),
        withinFileProvenance: new Map(),
        sqlDialect: dialect,
        resolution: { dialect: 'file-scoped', env: resolutionEnv },
      },
    );
  }

  if (id.calleeType === 'member') {
    if (!id.root || !id.method) return null;
    const dialect = resolveSiteDialectFromReceiver(id.siteReceiver, dbProvenanced) ?? sqlDialect ?? null;
    return identifyHandle(
      {
        format: 'typescript',
        root: id.root,
        receiver: id.receiver ?? id.root,
        method: id.method,
        sqlArgument: id.sqlArg,
        thisField: id.thisField,
        thisHeritage: id.thisHeritage,
        scope: id.scope,
      },
      {
        imports: new Map(),
        typeAnnotations: new Map(),
        bindings: new Map(),
        withinFileProvenance: new Map(),
        sqlDialect: dialect,
        resolution: { dialect: 'file-scoped', env: resolutionEnv },
      },
    );
  }

  return null;
}

/**
 * A file's DB-activity roots, less those proven not to be database receivers.
 * The per-file activity set counts any receiver handed a SQL literal, because
 * the per-file producer cannot see the project's packages or the cross-file
 * provenance; here both are known. A root is removed only on proof:
 *   - it is imported from a declared package that is not a database client
 *     (`expect` from `vitest`), or
 *   - it is imported from an in-repo module this run analyzed and the
 *     cross-file provenance did not credit it (a parser such as
 *     `extractTableNames` from `./sqlAst.js` runs no statement), or
 *   - it is a local assigned from a call to such a function.
 * A root the environment merely cannot bind (`trxClient` reached through
 * `this`, an ambient name), or an import that does not resolve to an analyzed
 * file, keeps its activity.
 *
 * @param file - The file whose roots these are.
 * @param roots - The file's DB-activity roots.
 * @param fileEnv - The file's bindings, DB-provenanced names (cross-file seeds
 *   included) and local interface fields.
 * @param declaredTypePackages - The project's declared packages.
 * @param proof - The run's import resolver and analyzed files.
 * @returns The roots that remain evidence of DB activity.
 */
export function provenDbActivity(
  file: string,
  roots: ReadonlySet<string>,
  fileEnv: FileRootEnv,
  declaredTypePackages: ReadonlySet<string> | undefined,
  proof: NonDbProof,
): Set<string> {
  const { bindings, dbProvenanced, interfaceFields } = fileEnv;
  const env: RootResolutionEnv = { catalog: TS_HANDLE_CATALOG, provenance: dbProvenanced, bindings, interfaceFields, declaredTypePackages };
  const fromNonDbPackage = (root: string): boolean => {
    env.importNotHandleReason = undefined;
    return classifyRootIdentifier(root, env) === 'not-handle' && env.importNotHandleReason !== undefined;
  };
  const uncreditedInRepoImport = (name: string): boolean => {
    if (dbProvenanced.has(name) || proof.resolve === null) return false;
    const binding = bindings.get(name) as { kind?: string; source?: string; importKind?: string; importedName?: string } | undefined;
    if (binding?.kind !== 'import' || !binding.source || (binding.importKind ?? 'named') !== 'named') return false;
    const target = proof.resolve(binding.source, file);
    if (target?.kind !== 'in-repo') return false;
    return proof.analyzedFunctions.get(target.path)?.has(binding.importedName ?? name) === true;
  };
  const assignedFromUncredited = (name: string): boolean => {
    if (dbProvenanced.has(name)) return false;
    const binding = bindings.get(name) as { kind?: string; value?: { kind?: string; calleeKind?: string; calleeName?: string } } | undefined;
    const value = binding?.kind === 'variable' ? binding.value : undefined;
    return value?.kind === 'call' && value.calleeKind === 'identifier' && !!value.calleeName && uncreditedInRepoImport(value.calleeName);
  };
  return new Set([...roots].filter((root) => !fromNonDbPackage(root) && !uncreditedInRepoImport(root) && !assignedFromUncredited(root)));
}

/**
 * The corpus-side mirror of `passesFileGate` for `mode !== 'names'` (the
 * producers always build `mode: 'hybrid'`). The `names` arm never runs, and
 * `hasSqlTag` — the one input the corpus producer cannot re-derive (it scans
 * source text) — arrives pre-extracted in the raw fact. The glob + provenance +
 * activity arms are byte-identical to the legacy gate.
 * @param filePath - The file.
 * @param hasSqlTag - Whether the site carries an SQL tag.
 * @param dbProvenanced - The file's DB-provenanced names.
 * @param dbActivity - The file's proven database activity.
 * @param gateGlobs - Paths always in database context (the schema config's file-gate globs).
 * @returns True when the file's queries are judged.
 */
export function passesFileGateRehydrated(
  filePath: string,
  hasSqlTag: boolean,
  dbProvenanced: ReadonlyMap<string, ProvenanceEvidence>,
  dbActivity: ReadonlySet<string>,
  gateGlobs: readonly string[],
): boolean {
  if (matchesAnyGlob(filePath, gateGlobs)) return true;
  if (dbProvenanced.size > 0) return true;
  if (dbActivity.size > 0) return true;
  return hasSqlTag;
}

/**
 * The TypeScript clause naming an unproven receiver: one shape per receiver
 * chain (a class field, a compound reference, a bare name).
 * @param receiver - The receiver chain text.
 * @param root - Its leftmost root identifier.
 * @param cause - Why the root is unproven.
 * @returns The clause.
 */
function describeTsReceiver(receiver: string, root: string, cause: string): string {
  if (receiver.startsWith('this.') || receiver.startsWith('super.')) {
    return `receiver \`${receiver}\` is a class field whose root \`${root}\` ${cause}`;
  }
  if (receiver.includes('.')) {
    return `receiver \`${receiver}\` is a runtime binding / compound reference whose root \`${root}\` ${cause}`;
  }
  return `receiver \`${receiver}\` has no in-repo declaration traceable to a DB handle (root \`${root}\` ${cause})`;
}

/** TypeScript's receiver model: bindings are per file. */
export const FILE_SCOPED_MODEL: ReceiverModel = {
  describeReceiver: describeTsReceiver,
  language: 'typescript', fold: foldTsReceiverEnvironment, passesDbContext: tsPassesDbContext, verdict: fileScopedHandleVerdict,
};
