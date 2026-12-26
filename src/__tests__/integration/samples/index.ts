/**
 * Every area's regression cases, merged: the rule-samples harness proves each
 * one through the same real audit as the registry's canonical samples.
 */
import { mergeCases } from './types.js';
import { LOOP_QUERY_CASES } from './loopQuery.js';
import { LOOP_QUERY_CALL_CASES } from './loopQueryCalls.js';
import { LOOP_QUERY_INVARIANT_CASES } from './loopQueryInvariant.js';
import { LOOP_QUERY_SHAPE_CASES } from './loopQueryShapes.js';
import { THRESHOLD_CASES } from './thresholds.js';
import { COMPLEXITY_CASES, FUNCTION_SIZE_CASES } from './complexity.js';
import { SHORTCUT_CASES } from './shortcuts.js';
import { READER_CASES } from './readers.js';
import { RULE_CASES } from './rules.js';
import { CONTRACT_CASES } from './contracts.js';
import { SIZE_CASES } from './sizes.js';
import { STYLE_CASES, DEFINED_CLASS_CASES } from './styles.js';
import { TOKEN_CASES } from './tokens.js';
import { TOKEN_USE_CASES } from './tokenUse.js';
import { SECRET_CASES } from './secrets.js';
import { GO_READER_CASES } from './goReaders.js';
import { TS_READER_CASES } from './tsReaders.js';
import { DATA_ACCESS_CASES } from './dataAccess.js';
import { SCHEMA_CASES } from './schema.js';
import { JSON_PLACEMENT_CASES } from './jsonPlacement.js';
import { VALIDATOR_PROVENANCE_CASES } from './validatorProvenance.js';
import { REACT_CASES } from './react.js';
import { ORPHAN_CASES } from './orphans.js';
import { ERROR_HANDLING_CASES } from './errorHandling.js';

/** Every area's regression cases by rule ID: the harness adds them to each rule's registry samples. */
export const CASES = mergeCases(LOOP_QUERY_CASES, LOOP_QUERY_CALL_CASES, LOOP_QUERY_INVARIANT_CASES, LOOP_QUERY_SHAPE_CASES, THRESHOLD_CASES, COMPLEXITY_CASES, FUNCTION_SIZE_CASES, DATA_ACCESS_CASES, SCHEMA_CASES, JSON_PLACEMENT_CASES, VALIDATOR_PROVENANCE_CASES, SHORTCUT_CASES, READER_CASES, RULE_CASES, CONTRACT_CASES, SIZE_CASES, STYLE_CASES, TOKEN_CASES, TOKEN_USE_CASES, SECRET_CASES, GO_READER_CASES, TS_READER_CASES, REACT_CASES, ORPHAN_CASES, ERROR_HANDLING_CASES, DEFINED_CLASS_CASES);
