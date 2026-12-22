/**
 * The three cross-language contract rules (`schema-field-mismatch`,
 * `missing-field`, `extra-field`), over the `wire-schemas` fact.
 *
 * Each language's reader (src/languages/<lang>/wireSchemas.ts) supplies the
 * fact; the comparison is the language-neutral core in
 * src/core/wireContract.ts. This file only binds the core's findings to rule
 * metadata: one rule per finding type.
 */

import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding } from '../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { checkWireContracts, type ContractFinding, type ContractRule } from '../../core/wireContract.js';

/** The shared declaration for the three contract rules. */
const SCHEMA_VALIDATOR_NEEDS = declareNeeds({
  typescript: { reads: ['wire-schemas'] },
  go: { reads: ['wire-schemas'] },
  lua: { unsupported: true },
});
type SchemaValidatorNeeds = typeof SCHEMA_VALIDATOR_NEEDS;

/** Each contract rule's severity: a broken contract fails at runtime. */
const CONTRACT_RULES: ReadonlyArray<{ ruleId: ContractRule; severity: Finding['severity'] }> = [
  { ruleId: 'schema-field-mismatch', severity: 'severe' },
  { ruleId: 'missing-field', severity: 'severe' },
  { ruleId: 'extra-field', severity: 'severe' },
];

/** The core's findings of one rule, as rule findings. */
function findingsFor(found: readonly ContractFinding[], ruleId: ContractRule, severity: Finding['severity']): Finding[] {
  return found
    .filter((f) => f.rule === ruleId)
    .map((f) => ({ ruleId, severity, message: f.message, suggestion: f.suggestion, file: f.file, line: f.line, symbol: f.fieldName }));
}

/** One contract rule over the `wire-schemas` fact. */
function contractRule({ ruleId: id, severity }: (typeof CONTRACT_RULES)[number]): RuleDefinition<SchemaValidatorNeeds> {
  const meta = RULE_REGISTRY[id];
  return {
    id,
    analyzer: 'schema-validator',
    needs: SCHEMA_VALIDATOR_NEEDS,
    severity,
    message: meta.message,
    docs: meta.docs,
    thresholds: meta.thresholds,
    samples: meta.samples,
    async analyze(ctx): Promise<Finding[]> {
      return findingsFor(checkWireContracts(ctx.facts['wire-schemas']), id, severity);
    },
  };
}

/** The three contract rules, in registry order. */
export const schemaValidatorRules: readonly RuleDefinition<SchemaValidatorNeeds>[] = CONTRACT_RULES.map(contractRule);
