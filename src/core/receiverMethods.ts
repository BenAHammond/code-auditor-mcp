/**
 * Grouping a file's methods by the type whose receiver they take, so a rule can
 * judge every method of one type together (which lock guards which field,
 * which methods write a shared map).
 */
import type { ConcurrencyPrimitivesFact } from '../facts/concurrency.js';

/**
 * The methods with a receiver, keyed by scope and receiver type.
 *
 * @param facts - Every method's concurrency facts.
 * @returns Scope-and-type key → that type's methods, in input order.
 */
export function methodsByType(facts: readonly ConcurrencyPrimitivesFact[]): Map<string, ConcurrencyPrimitivesFact[]> {
  const byType = new Map<string, ConcurrencyPrimitivesFact[]>();
  for (const f of facts) {
    const r = f.access?.receiver;
    if (!r) continue;
    const key = `${f.scope}\0${r.type}`;
    const list = byType.get(key);
    if (list) list.push(f);
    else byType.set(key, [f]);
  }
  return byType;
}
