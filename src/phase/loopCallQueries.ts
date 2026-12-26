/**
 * The half of `loop-queries` that follows a call out of its loop: a loop that
 * calls a function which runs a query, itself or through the functions it
 * calls, runs that query once per item. A query a function runs only when a value
 * it holds is missing (a cache) does not count: the loop does not pay per item.
 */

import type { LoopQueryFact, ResolvedQuery } from './types.js';
import type { CallResolver } from '../languages/languageSupportTypes.js';
import type { FunctionIndexFact } from '../facts/functionIndex.js';
import type { LoopCallFact } from '../facts/imports.js';

/** The next step from a function toward the nearest query it reaches. */
interface Step {
  readonly query: ResolvedQuery;
  readonly next: FunctionIndexFact | null;
}

/** A function as a reader names it: `Store.Get`, or `load`. */
function label(fn: FunctionIndexFact): string {
  return fn.receiver ? `${fn.receiver.type}.${fn.name}` : fn.name;
}

/** Finds the innermost indexed function around a line of a file. */
function functionFinder(functions: readonly FunctionIndexFact[]): (file: string, line: number) => FunctionIndexFact | null {
  const byFile = new Map<string, FunctionIndexFact[]>();
  for (const fn of functions) {
    const list = byFile.get(fn.file);
    if (list) list.push(fn);
    else byFile.set(fn.file, [fn]);
  }
  return (file, line) => {
    let best: FunctionIndexFact | null = null;
    for (const fn of byFile.get(file) ?? []) {
      if (fn.line <= line && line <= fn.endLine && (!best || fn.line >= best.line)) best = fn;
    }
    return best;
  };
}

/** Every function that reaches a query, with its first step on a shortest path. */
function stepsToQuery(
  functions: readonly FunctionIndexFact[],
  queries: readonly ResolvedQuery[],
  functionAt: (file: string, line: number) => FunctionIndexFact | null,
  resolve: CallResolver,
): Map<FunctionIndexFact, Step> {
  const callers = new Map<FunctionIndexFact, FunctionIndexFact[]>();
  for (const caller of functions) {
    const onMiss = new Set(caller.onMiss?.calls);
    for (const call of new Set(caller.functionCalls)) {
      if (onMiss.has(call)) continue;
      for (const callee of resolve(call, caller)) {
        const list = callers.get(callee);
        if (list) list.push(caller);
        else callers.set(callee, [caller]);
      }
    }
  }
  const steps = new Map<FunctionIndexFact, Step>();
  for (const query of queries) {
    const fn = functionAt(query.file, query.line);
    if (!fn || (fn.onMiss && query.line > fn.onMiss.after)) continue;
    // A function that reads and then writes per item (read a sequence, insert a
    // row) is answered by the write's fix, so its write is the query it names.
    const held = steps.get(fn);
    if (!held || (!held.query.writesRows && query.writesRows)) steps.set(fn, { query, next: null });
  }
  // Breadth first from the querying functions; the Map yields what is added.
  for (const [fn, step] of steps) {
    for (const caller of callers.get(fn) ?? []) {
      if (!steps.has(caller)) steps.set(caller, { query: step.query, next: fn });
    }
  }
  return steps;
}

/**
 * The loops that reach a query through a call.
 *
 * @param loopCalls - The run's `loop-calls` fact.
 * @param functions - The run's `function-index` fact.
 * @param queries - The run's proven query calls.
 * @param resolve - The call resolver over the same functions.
 * @param direct - Loops already reported for a query in their own body.
 * @returns `direct`, each finding whose call reaches a query in another function
 *   naming it (`reaches`), then one fact per other loop, at the first call that
 *   reaches a query.
 */
export function loopCallQueries(
  loopCalls: readonly LoopCallFact[],
  functions: readonly FunctionIndexFact[],
  queries: readonly ResolvedQuery[],
  resolve: CallResolver,
  direct: readonly LoopQueryFact[],
): LoopQueryFact[] {
  if (loopCalls.length === 0) return [...direct];
  const functionAt = functionFinder(functions);
  const proven = queries.filter((q) => q.handleVerdict?.kind === 'handle');
  const steps = stepsToQuery(functions, proven, functionAt, resolve);

  // A direct finding on a call that reaches a query elsewhere (the TypeScript
  // provenance reads a call to an imported query function as a query) names
  // where that query is, like a finding this adds.
  const directAt = new Map(direct.map((d, i) => [`${d.file}\0${d.line}`, i]));
  const merged = [...direct];
  const reported = new Set(direct.map((d) => `${d.file}\0${d.loopLine}`));
  const ordinals = new Map<string, number>();
  const out: LoopQueryFact[] = [];
  for (const site of loopCalls) {
    const loop = `${site.file}\0${site.loopLine}`;
    const at = directAt.get(`${site.file}\0${site.line}`);
    if (reported.has(loop) && at === undefined) continue;
    const caller = functionAt(site.file, site.line);
    // The index leaves out calls of the function's own parameters and locals.
    if (!caller?.functionCalls.includes(site.call)) continue;
    const callee = resolve(site.call, caller).find((fn) => fn !== caller && steps.has(fn));
    if (!callee) continue;
    const reaches = path(callee, steps);
    if (at !== undefined) {
      if (!merged[at].reaches) merged[at] = { ...merged[at], reaches, writes: merged[at].writes || reaches.writes };
      continue;
    }
    reported.add(loop);
    const base = `${label(caller)}:loop-call`;
    const ordinal = ordinals.get(`${site.file}\0${base}`) ?? 0;
    ordinals.set(`${site.file}\0${base}`, ordinal + 1);
    out.push({
      file: site.file,
      line: site.line,
      column: site.column,
      symbol: ordinal === 0 ? base : `${base}#${ordinal}`,
      loopLine: site.loopLine,
      depth: site.depth,
      reaches,
      writes: reaches.writes,
      invariant: site.invariant,
    });
  }
  return [...merged, ...out];
}

/** The functions from `callee` to the query it reaches, and that query. */
function path(callee: FunctionIndexFact, steps: ReadonlyMap<FunctionIndexFact, Step>): NonNullable<LoopQueryFact['reaches']> {
  // `callee` has a step (the caller checked), and every step's `next` does.
  let step = steps.get(callee) as Step;
  const through = [label(callee)];
  while (step.next) {
    through.push(label(step.next));
    step = steps.get(step.next) as Step;
  }
  return { through, file: step.query.file, line: step.query.line, writes: step.query.writesRows };
}
