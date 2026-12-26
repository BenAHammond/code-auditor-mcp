/**
 * R3 (Spec 70 criterion 8): a member call whose static argument parses as SQL
 * proves its receiver a database handle. This module holds the site record and
 * how a proof is credited, shared by the AST build (provenance.ts) and the
 * receiver model (receiverModel.ts) so neither imports the other's module.
 */

import type { ProvenanceEvidence } from '../../facts/provenanceEvidence.js';
import { deriveMemberPath, deriveThisMemberPath } from '../../core/provenance/rootClassification.js';

/**
 * A serializable R3 site — one member-expression call whose static SQL argument
 * is a parseable literal, exactly the sites `applySqlArgumentInference` folds
 * `identifyHandle` over. `format` is absent because the R3 path is always
 * `typescript` (Go resolves cross-file and has no TS `RootResolutionEnv`). The
 * receiver-provenance corpus consumers carry this per file and re-run
 * `identifyHandle` corpus-side with the seeded provenance + rehydrated bindings.
 */
export interface R3Site {
  readonly root: string;
  readonly receiver: string;
  readonly method: string;
  readonly sqlArgument: string;
  readonly thisField: boolean;
  /** The enclosing class's base-class heritage text (`WorkflowEntrypoint<Env>`),
   *  or null when the site is not a `this` reference or the enclosing class has no
   *  base class (Spec 70 Q3). Resolved at fold time, not here — the raw `extends`
   *  text is carried so the fold can look it up in declared dependencies' `.d.ts`.
   */
  readonly thisHeritage: string | null;
}

/**
 * Credit a SQL-argument proof (R3) to the receiver's root. The proof is about the
 * receiver, not the root: `env.DB.prepare("SELECT …")` proves `env.DB`, so the
 * credit is scoped to the member path `['DB']`. A receiver that is the root
 * itself (`db.prepare(…)`), or whose path is not a plain identifier chain, credits
 * the root unscoped. A second proof under the same root widens the scope; an
 * unscoped credit already present is left alone.
 *
 * @param dbProvenanced the file's provenance map, mutated in place
 * @param root the receiver's root identifier
 * @param receiver the receiver's member-chain text, left of the method
 * @param thisField whether the receiver bottoms out at `this`/`super`
 */
export function creditSqlArgumentRoot(
  dbProvenanced: Map<string, ProvenanceEvidence>,
  root: string,
  receiver: string,
  thisField: boolean,
): void {
  const path = thisField ? deriveThisMemberPath(root, receiver) : deriveMemberPath(root, receiver, false);
  const existing = dbProvenanced.get(root);
  if (existing && (existing.reason !== 'sql-argument' || !existing.memberPaths)) return;
  const unscoped = path.length === 0;
  const memberPaths = unscoped ? undefined : [...(existing?.memberPaths ?? []), path];
  dbProvenanced.set(root, {
    identifier: root,
    reason: 'sql-argument',
    source: 'SQL argument parses as a statement (Spec 70 R3)',
    chain: [],
    ...(memberPaths ? { memberPaths } : {}),
  });
}
