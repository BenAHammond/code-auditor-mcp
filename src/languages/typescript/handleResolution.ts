/**
 * TypeScript-family handle resolution: how a call's receiver is proven a
 * database handle in a TypeScript, TSX or JavaScript file.
 */
import { TS_HANDLE_CATALOG } from './tsEcosystem.js';
import type { ResolutionImplementation } from '../provenance/handleIdentification.js';
import { describeUnprovenCause } from '../provenance/handleIdentification.js';
import { classifyRootIdentifier, deriveMemberPath, deriveThisMemberPath, literalBoundRootReason, type RootResolutionEnv } from '../../core/provenance/rootClassification.js';
import { TYPESCRIPT_FIELD_WORDING } from '../unprovenBinding.js';
import { extractTsWithinFileProvenance } from './provenanceExtract.js';
import { classifyFileScopedProvenance } from '../../core/provenance/fileScopedProvenance.js';

/**
 * The TypeScript-family implementation, shared by `typescript`/`tsx`/`javascript`.
 * The three formats differ only by file extension; their receiver resolution is
 * identical, so one implementation serves all three keys.
 */
export const typescriptResolution: ResolutionImplementation = {
  format: 'typescript',
  resolveRoot(site, facts) {
    if (facts.resolution.dialect !== 'file-scoped') {
      return { root: site.root, disposition: 'unproven', reason: 'missing TypeScript resolution environment' };
    }
    const env = facts.resolution.env;
    // Clear the ambient-rejection + import-resolution out-params before
    // classifying — the reason below reads them only when this classification
    // set them, never a stale value from a prior site sharing the env.
    env.ambientRejectionReason = undefined;
    env.importResolutionReason = undefined;
    env.importNotHandleReason = undefined;
    const shape = {
      thisField: site.thisField,
      memberPath: site.thisField
        ? deriveThisMemberPath(site.root, site.receiver)
        : deriveMemberPath(site.root, site.receiver, false),
      thisHeritage: site.thisHeritage,
      scope: site.scope,
    };
    const classified = classifyRootIdentifier(site.root, env, 0, shape);
    // The package discriminant (not the method name) decides the disposition: an
    // unrecognized root is `unproven` (cannot-fire), never downgraded by method
    // shape — `join` is `Array.prototype.join` and also `SQL JOIN`.
    const disposition = classified;
    // A root bound to a literal or built-in value disproves as firmly as a
    // non-DB package import: `lines.push("INSERT …")` on a local array is text.
    const literalReason = disposition === 'not-handle' ? literalBoundRootReason(site.root, env, shape) : undefined;
    return {
      root: site.root,
      disposition,
      reason:
        disposition === 'unproven'
          ? env.ambientRejectionReason ?? env.importResolutionReason ?? describeUnprovenCause(site.root, unscopedProvenance(env.provenance), env.bindings.get(site.root), TYPESCRIPT_FIELD_WORDING)
          : disposition === 'not-handle'
            ? env.importNotHandleReason ?? literalReason ?? disposition
            : disposition,
      conclusive: disposition === 'not-handle' && (env.importNotHandleReason !== undefined || literalReason !== undefined),
    };
  },
  extract(ast, adapter, sourceCode) {
    return { kind: 'file-scoped', projection: extractTsWithinFileProvenance(ast, adapter, sourceCode) };
  },
  classify(extract, extraSeeds = new Map(), _goPackageBindings, typeEnv) {
    if (extract.kind !== 'file-scoped') {
      throw new Error(`TypeScript resolution classified a ${extract.kind} within-file extract`);
    }
    return classifyFileScopedProvenance(extract.projection, TS_HANDLE_CATALOG, extraSeeds, typeEnv);
  },
};

/** The provenance names credited for the whole root. A credit scoped to a
 *  member path (`env` proven only for `env.DB`) does not make an uncovered
 *  receiver under it (`env.BOARD`) a misclassified handle. */
function unscopedProvenance(provenance: RootResolutionEnv['provenance']): { readonly has: (key: string) => boolean } {
  return { has: (key) => { const e = provenance.get(key); return !!e && !e.memberPaths; } };
}

