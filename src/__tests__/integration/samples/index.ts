/**
 * Every area's regression cases, merged: the rule-samples harness proves each
 * one through the same real audit as the registry's canonical samples.
 */
import { mergeCases } from './types.js';
import { LOOP_QUERY_CASES } from './loopQuery.js';

/** Every area's regression cases by rule ID: the harness adds them to each rule's registry samples. */
export const CASES = mergeCases(LOOP_QUERY_CASES);
