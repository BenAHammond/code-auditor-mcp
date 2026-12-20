/**
 * The proposals that hold on today's code: mined naming conventions mapped to
 * rules (`proposeRules`), then run through the rule engine itself, keeping only
 * those it reports nothing for. Shared by `conventions propose` and `init`, so
 * both offer exactly the same rules.
 */
import { createAuditRunner } from '../auditRunner.js';
import { initParsers } from '../languages/index.js';
import { keepRulesThatHold, proposeRules, type ConventionRow, type DroppedRule, type ProposalResult, type ProposedNamingRule } from './proposeRules.js';

/** The held rules, the dropped ones with why, and what the miner left out. */
export interface HeldProposals {
  rules: ProposedNamingRule[];
  dropped: DroppedRule[];
  skipped: ProposalResult['skipped'];
  support: Record<string, number>;
}

/**
 * Map mined conventions to rules and keep those the engine reports nothing for.
 * @param rows - Rows of the `conventions` table.
 * @param projectRoot - The project the rules are for (paths are made relative to it).
 * @returns The rules that hold today, and those dropped.
 */
export async function heldProposals(rows: readonly ConventionRow[], projectRoot: string): Promise<HeldProposals> {
  const { rules: candidates, skipped, support } = proposeRules(rows, projectRoot);
  if (candidates.length === 0) return { rules: [], dropped: [], skipped, support };
  await initParsers();
  const check = await createAuditRunner({ projectRoot, rules: candidates }).run();
  const invariants = check.analyzerResults?.invariants;
  if (!invariants || (check.metadata?.diagnostics ?? []).some((d: { kind?: string }) => d.kind === 'config-error')) {
    throw new Error('could not check the proposals against the code: the invariants analyzer did not run them');
  }
  const { held, dropped } = keepRulesThatHold(candidates, invariants.violations ?? []);
  return { rules: held, dropped, skipped, support };
}
