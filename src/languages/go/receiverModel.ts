/**
 * Moved from phase/receiverConsumers.ts.
 */
import { EMPTY_HANDLE_CATALOG } from '../../core/provenance/handleCatalog.js';
import path from 'node:path';
import type { ProvenanceEvidence } from '../provenance/provenance.js';
import { identifyHandle, type HandleVerdict } from '../provenance/handleIdentification.js';
import type { GoBinding } from './goResolution.js';
import { goCallValue } from './goResolution.js';
import type { FileReceiverEnv, FoldOptions, FoldResult, DbContextEvidence, HandleIdentity, ReceiverModel } from '../provenance/receiverModel.js';

/**
 * Go's model: bindings are shared across a package, so the cross-file seed is
 * the provenanced set and the extract supplies the binding/import env.
 * @param opts - The file and the run's rehydrated extracts and seeds.
 * @returns The file's receiver environment.
 */
export function foldGoReceiverEnvironment(opts: FoldOptions): FoldResult {
  const { file, packageScopedExtracts, packageBindingsByScope, seeds } = opts;
  const seed = seeds.get(file) ?? new Map<string, ProvenanceEvidence>();
  const goExtract = packageScopedExtracts.get(file);
  return {
    language: 'go',
    catalog: EMPTY_HANDLE_CATALOG,
    dbProvenanced: seed,
    bindings: new Map(),
    bindingsByScope: new Map(),
    packageEnv: {
      provenance: seed,
      bindings: goExtract?.bindings ?? new Map<string, GoBinding>(),
      imports: goExtract?.imports ?? new Map<string, string>(),
      // A Go package is its directory: sibling files share its bindings.
      packageBindings: packageBindingsByScope.get(path.dirname(file)),
    },
    interfaceFields: undefined,
  };
}

/**
 * Whether a Go file is in database context: an SQL tag, or a package holding a
 * DB-provenanced name.
 * @param file - The file.
 * @param hasSqlTag - Whether the site carries an SQL tag.
 * @param evidence - The run's database-context evidence.
 * @returns True when the file's queries are judged.
 */
export function goPassesDbContext(file: string, hasSqlTag: boolean, evidence: DbContextEvidence): boolean {
  return hasSqlTag || evidence.dbPackages.has(path.dirname(file));
}

/**
 * The package-scoped model's verdict: a member call on a root bound anywhere in
 * the package, at the call's function scope.
 * @param id - The call site's identity.
 * @param env - The file's receiver environment.
 * @returns Whether its receiver is a database handle, or null when not judged.
 */
export function packageScopedHandleVerdict(id: HandleIdentity, env: FileReceiverEnv): HandleVerdict | null {
  const { packageEnv, sqlDialect } = env;
  if (!packageEnv || id.calleeType !== 'member' || !id.root || !id.method) return null;
  // Scope 0 is package level: no function's locals apply.
  const scoped = id.scope > 0 ? { ...packageEnv, scope: id.scope } : packageEnv;
  if (id.resultOf && goCallValue(id.resultOf.receiver, id.resultOf.method, scoped) === 'not-handle') return null;
  return identifyHandle(
    {
      format: 'go',
      root: id.root,
      receiver: id.receiver ?? id.root,
      method: id.method,
      sqlArgument: id.sqlArg,
      thisField: false,
    },
    {
      imports: new Map(),
      typeAnnotations: new Map(),
      bindings: new Map(),
      withinFileProvenance: new Map(),
      sqlDialect: sqlDialect ?? null,
      resolution: { dialect: 'package-scoped', env: scoped },
    },
  );
}

/** Go's receiver model: bindings are shared across a package. */
export const PACKAGE_SCOPED_MODEL: ReceiverModel = {
  // Every Go receiver is a selector chain, so one shape names it.
  describeReceiver: (receiver, root, cause) => `receiver \`${receiver}\` has root \`${root}\` that ${cause}`,
  language: 'go', fold: foldGoReceiverEnvironment, passesDbContext: goPassesDbContext, verdict: packageScopedHandleVerdict,
};
