/**
 * Usage-pair mining: which calls may be mined as a pair's consequent.
 */
import { describe, it, expect } from 'vitest';
import { mineUsagePairsFromFacts, type MineCallRow, type UsagePairFuncRow } from './conventionMiner.js';
import { DEFAULT_MINING_CONFIG } from '../phase/conventionMining.js';
import { dischargeKey } from '../languages/readers/callDischarges.js';

/** Twenty-five functions (above the default 20-caller floor) that all call
 *  `begin`; each also calls `extra`, on begin's result when `onResult`. */
function corpus(extra: string, onResult = true): { funcs: UsagePairFuncRow[]; calls: MineCallRow[]; discharges: Map<number, Set<string>> } {
  const funcs: UsagePairFuncRow[] = [{ id: 0, name: 'begin', file_path: '/p/db.ts', line_number: 1 }];
  const calls: MineCallRow[] = [];
  const discharges = new Map<number, Set<string>>();
  for (let i = 1; i <= 25; i++) {
    funcs.push({ id: i, name: `save${i}`, file_path: `/p/save${i}.ts`, line_number: 1 });
    calls.push({ caller_id: i, callee_name: 'begin' }, { caller_id: i, callee_name: extra });
    discharges.set(i, new Set(onResult ? [dischargeKey(['begin', extra])] : []));
  }
  return { funcs, calls, discharges };
}

describe('mineUsagePairsFromFacts consequents', () => {
  it('mines a call every caller makes on the antecedent\'s result', () => {
    const { funcs, calls, discharges } = corpus('tx.commit');
    const mined = mineUsagePairsFromFacts(funcs, calls, discharges, DEFAULT_MINING_CONFIG);
    expect(mined.some((c) => JSON.stringify(c).includes('tx.commit'))).toBe(true);
  });

  it('never mines a call that only co-occurs (`errors.Is(err, …)` beside `decode`)', () => {
    const { funcs, calls, discharges } = corpus('errors.Is', false);
    const mined = mineUsagePairsFromFacts(funcs, calls, discharges, DEFAULT_MINING_CONFIG);
    expect(mined).toEqual([]);
  });

  it('never mines a method of a call result (`db.select().from(t)` -> `().from`)', () => {
    const { funcs, calls, discharges } = corpus('().from');
    const mined = mineUsagePairsFromFacts(funcs, calls, discharges, DEFAULT_MINING_CONFIG);
    expect(mined.some((c) => JSON.stringify(c).includes('().from'))).toBe(false);
  });
});
