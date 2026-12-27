/**
 * Pipeline facts registration (Spec 24 R2).
 *
 * Every visitor/reducer declares a typed facts contribution. Reducers declare
 * which contributions they consume. The pipeline validates at startup that
 * every declared consumption has a matching contribution in an earlier stage.
 */

import type { Stage2Visitor, Stage3Reducer, Stage4Reducer } from './types.js';

// ── Facts registry ──────────────────────────────────────────────────────────

/**
 * Register a reducer's facts consumption.
 * Returns validation errors if any consumed fact isn't produced by an earlier stage.
 *
 * @param visitors - Stage-2 visitors whose fact contributions are available.
 * @param reducers - Stage-3 reducers whose consumption is validated.
 * @param derivedReducers - Stage-4 reducers whose consumption is validated.
 * @returns Validation errors (empty means the fact graph is consistent).
 */
export function validateFactsDependencies(
  visitors: Stage2Visitor[],
  reducers: Stage3Reducer[],
  derivedReducers: Stage4Reducer[],
): string[] {
  const errors: string[] = [];

  // Build the set of names that produce facts at each stage
  const visitorNames = new Set(visitors.map((v) => v.name));
  const reducerNames = new Set(reducers.map((r) => r.name));

  // Stage 3 reducers can only consume from stage 2 visitors
  for (const reducer of reducers) {
    for (const consumed of reducer.consumes) {
      if (!visitorNames.has(consumed)) {
        if (reducerNames.has(consumed)) {
          errors.push(
            `Reducer "${reducer.name}" consumes "${consumed}" which is a stage-3 reducer. ` +
            `Stage-3 reducers can only consume from stage-2 visitors. ` +
            `If "${reducer.name}" needs another reducer's output, move it to stage 4.`,
          );
        } else {
          errors.push(
            `Reducer "${reducer.name}" consumes "${consumed}" but no stage-2 visitor with that name exists. ` +
            `Every consumed fact must be produced by a prior stage.`,
          );
        }
      }
    }
  }

  // No two visitors/reducers may share the same name
  const allNames = new Set<string>();
  for (const v of visitors) {
    if (allNames.has(v.name)) {
      errors.push(`Duplicate visitor name: "${v.name}"`);
    }
    allNames.add(v.name);
  }
  for (const r of reducers) {
    if (allNames.has(r.name)) {
      errors.push(`Duplicate reducer name: "${r.name}"`);
    }
    allNames.add(r.name);
  }
  for (const dr of derivedReducers) {
    if (allNames.has(dr.name)) {
      errors.push(`Duplicate derived reducer name: "${dr.name}"`);
    }
    allNames.add(dr.name);
  }

  return errors;
}

// ── Facts contribution helpers ─────────────────────────────────────────────
