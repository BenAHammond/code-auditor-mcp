/**
 * A receiver map field written from a goroutine with no lock held, while other
 * code of the same type also writes it. Go's runtime aborts the process on
 * concurrent map writes, so the second writer need not be a goroutine itself.
 *
 * A goroutine reaches a write when it calls a receiver method (one level,
 * `go s.m()` included) that makes it. A write its own literal makes is a write
 * to the captured receiver, which the captured-variable race check
 * (languages/go/goroutineRaces.ts) already reports. A write is
 * unlocked when no receiver mutex is held at that point of its own function
 * (see src/languages/go/goMapWrites.ts).
 */

import type { ConcurrencyPrimitivesFact } from '../facts/concurrency.js';

type Method = ConcurrencyPrimitivesFact;

/** One unlocked map write a goroutine reaches, with another write of the same map. */
export interface GoroutineMapWrite {
  /** The method whose `go` statement starts the goroutine. */
  method: Method;
  goLine: number;
  receiver: string;
  field: string;
  /** The receiver method the goroutine calls that makes the write. */
  via: string;
  /** The method that also writes the map. */
  otherWriter: string;
}

/** The methods of each receiver type, keyed by package directory and type. */
function methodsByType(facts: readonly Method[]): Map<string, Method[]> {
  const byType = new Map<string, Method[]>();
  for (const f of facts) {
    const r = f.access?.receiver;
    if (!r) continue;
    const key = `${f.scope}\0${r.type}`;
    byType.set(key, [...(byType.get(key) ?? []), f]);
  }
  return byType;
}

/** One write site: the method it is in and its line. */
interface Site { method: Method; line: number }

/**
 * Every goroutine that writes a receiver map field with no lock held while
 * another site of the same type writes that field.
 *
 * @param facts - The run's `concurrency-primitives` fact (one per Go function).
 * @returns One entry per goroutine and map field.
 */
export function goroutineMapWrites(facts: readonly Method[]): GoroutineMapWrite[] {
  const out: GoroutineMapWrite[] = [];
  for (const methods of methodsByType(facts).values()) {
    const byName = new Map(methods.map((m) => [m.name, m]));
    // Every write site of each field, goroutine literals included.
    const writers = new Map<string, Site[]>();
    const addSite = (field: string, site: Site) => writers.set(field, [...(writers.get(field) ?? []), site]);
    for (const m of methods) {
      for (const w of m.access.mapWrites ?? []) addSite(w.field, { method: m, line: w.line });
      for (const g of m.access.goroutines ?? []) for (const w of g.writes) addSite(w.field, { method: m, line: w.line });
    }
    for (const m of methods) {
      for (const g of m.access.goroutines ?? []) {
        const reached: Array<{ field: string; site: Site; via: string }> = [];
        for (const name of g.calls) {
          const callee = byName.get(name);
          if (!callee) continue;
          for (const w of callee.access.mapWrites ?? []) {
            if (!w.locked) reached.push({ field: w.field, site: { method: callee, line: w.line }, via: name });
          }
        }
        const reported = new Set<string>();
        for (const r of reached) {
          if (reported.has(r.field)) continue;
          const other = (writers.get(r.field) ?? []).find((s) => s.method !== r.site.method || s.line !== r.site.line);
          if (!other) continue;
          reported.add(r.field);
          out.push({ method: m, goLine: g.line, receiver: m.access.receiver?.name ?? '', field: r.field, via: r.via, otherWriter: other.method.name });
        }
      }
    }
  }
  return out;
}
