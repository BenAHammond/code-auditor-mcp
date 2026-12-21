/**
 * Guarded-by, learned from a Go type's own methods: a field is guarded by a
 * mutex field of the same receiver when most of the methods that touch the
 * field hold that mutex. A method that touches the field without holding it is
 * a data race waiting for a second goroutine.
 *
 * A method holds a mutex when it locks it itself (`s.mu.Lock()`, released or
 * not), when it calls a receiver method that takes the mutex and leaves it held
 * (`s.lock()`), or when every receiver method that calls it holds the mutex
 * (`bumpHeld`, documented to run under its callers' lock). Callers outside the
 * type's methods are not seen, so a method with no method callers is judged by
 * its own body.
 */

import type { ConcurrencyPrimitivesFact } from '../facts/concurrency.js';

/** A guarded field touched without its guard. */
export interface UnguardedAccess {
  method: ConcurrencyPrimitivesFact;
  receiver: string;
  field: string;
  lock: string;
  /** Methods touching the field that hold the lock, and all that touch it. */
  held: number;
  total: number;
}

/** The share of a field's methods that must hold a lock before it guards the field. */
export const GUARD_SHARE = 0.75;
/** The fewest methods holding the lock before it guards the field. */
export const GUARD_MIN_HOLDERS = 3;

type Method = ConcurrencyPrimitivesFact;

/** The methods of each receiver type, keyed by package directory and type. */
function methodsByType(facts: readonly Method[]): Map<string, Method[]> {
  const byType = new Map<string, Method[]>();
  for (const f of facts) {
    const r = f.access?.receiver;
    if (!r) continue;
    const key = `${f.scope}\0${r.type}`;
    const list = byType.get(key) ?? [];
    list.push(f);
    byType.set(key, list);
  }
  return byType;
}

/** Whether each method holds `lock`, for one type's methods. */
function holdersOf(methods: readonly Method[], lock: string): Set<Method> {
  // A helper that takes the lock and leaves it held for its caller (`lock()`).
  const lockHelpers = new Set(methods
    .filter((m) => m.access.locks.includes(lock) && !m.access.unlocks.includes(lock))
    .map((m) => m.name));
  const holdsItself = (m: Method) => m.access.locks.includes(lock)
    || m.access.selfCalls.some((c) => lockHelpers.has(c));
  const holders = new Set(methods.filter(holdsItself));
  // A helper called only from methods that hold the lock holds it too, through
  // any depth of such helpers: grow the set until no method joins.
  for (let grew = true; grew;) {
    grew = false;
    for (const m of methods) {
      if (holders.has(m)) continue;
      const callers = methods.filter((c) => c.access.selfCalls.includes(m.name));
      if (callers.length > 0 && callers.every((c) => holders.has(c))) { holders.add(m); grew = true; }
    }
  }
  return holders;
}

/**
 * Every method that touches a guarded field without holding its guard.
 *
 * @param facts - The run's `concurrency-primitives` fact (one per Go function).
 * @returns One entry per method, field and guard violated.
 */
export function unguardedAccesses(facts: readonly Method[]): UnguardedAccess[] {
  const out: UnguardedAccess[] = [];
  for (const methods of methodsByType(facts).values()) {
    const lockFields = new Set(methods.flatMap((m) => [...m.access.locks, ...m.access.unlocks]));
    if (lockFields.size === 0) continue;
    const holders = new Map([...lockFields].map((l) => [l, holdersOf(methods, l)]));
    const fields = new Set(methods.flatMap((m) => m.access.fields).filter((f) => !lockFields.has(f)));
    for (const field of fields) {
      const touching = methods.filter((m) => m.access.fields.includes(field));
      let guard: { lock: string; held: number; set: Set<Method> } | null = null;
      for (const [lock, set] of holders) {
        const held = touching.filter((m) => set.has(m)).length;
        if (held >= GUARD_MIN_HOLDERS && held / touching.length >= GUARD_SHARE && held > (guard?.held ?? 0)) guard = { lock, held, set };
      }
      if (!guard) continue;
      for (const m of touching) {
        if (guard.set.has(m)) continue;
        // Grouping keeps only methods with a receiver, so the name is present.
        out.push({ method: m, receiver: m.access.receiver?.name ?? '', field, lock: guard.lock, held: guard.held, total: touching.length });
      }
    }
  }
  return out;
}
