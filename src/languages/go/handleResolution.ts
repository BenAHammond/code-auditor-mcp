/** Go handle resolution: how a call's receiver is proven a database handle in a Go file. */
import type { ResolutionImplementation } from '../provenance/handleIdentification.js';
import {
  classifyGoRootIdentifier,
  classifyGoSelector,
  goReceiverPackage,
  goDbCallSendsStatement,
  buildGoImportMap,
  buildGoBindingEnv,
  classifyGoBindings,
  describeGoUnprovenCause,
  goRootIsImport,
} from './goResolution.js';

/** The Go implementation. */
export const goResolution: ResolutionImplementation = {
  format: 'go',
  resolveRoot(site, facts) {
    if (facts.resolution.dialect !== 'package-scoped') {
      return { root: site.root, disposition: 'unproven', reason: 'missing Go resolution environment' };
    }
    const env = facts.resolution.env;
    const classified = classifyGoRootIdentifier(site.root, env);
    // A chain through struct fields (`r.db.Exec` with `r *Repo`, `Repo.db
    // *sql.DB`) is proven by the field's declared type, whatever SQL it carries.
    const members = site.receiver.split('.').slice(1);
    const throughFields = classified === 'handle' ? null : classifyGoSelector(site.root, members, env);
    // The package discriminant (not the method name) decides the disposition: an
    // unrecognized root is `unproven` (cannot-fire), never downgraded by method
    // shape — `join` is `Array.prototype.join` and also `SQL JOIN`.
    const handle = throughFields === 'handle' || classified === 'handle';
    // A proven handle's call is a query only if its package's API says the
    // method sends a statement: `db.Stats()` and `sql.OpenDB(…)` send none.
    const pkg = handle ? goReceiverPackage(site.root, members, env) : null;
    if (handle && !goDbCallSendsStatement(pkg, site.method)) {
      return { root: site.root, disposition: 'not-handle', reason: `${site.method} on a ${pkg} value sends no statement`, conclusive: true };
    }
    const disposition = handle ? 'handle' : classified;
    return {
      root: site.root,
      disposition,
      conclusive: disposition === 'not-handle' && goRootIsImport(site.root, env),
      reason:
        disposition === 'unproven'
          ? describeGoUnprovenCause(site.root, env)
          : disposition,
    };
  },
  extract(ast, adapter, sourceCode) {
    return {
      kind: 'package-scoped',
      projection: {
        imports: buildGoImportMap(ast, adapter),
        bindings: buildGoBindingEnv(ast, adapter, sourceCode),
      },
    };
  },
  classify(extract, extraSeeds = new Map(), goPackageBindings) {
    if (extract.kind !== 'package-scoped') {
      throw new Error(`Go resolution classified a ${extract.kind} within-file extract`);
    }
    // `classifyGoBindings` seeds DB packages + classifies every binding; the
    // cross-file `extraSeeds` merge is the one step `computeTsWithinFileProvenance`
    // applied *outside* `buildGoWithinFileProvenance`, so it is reproduced here.
    const prov = classifyGoBindings(extract.projection.imports, extract.projection.bindings, goPackageBindings);
    for (const [name, evidence] of extraSeeds) {
      if (!prov.has(name)) prov.set(name, evidence);
    }
    return prov;
  },
};
