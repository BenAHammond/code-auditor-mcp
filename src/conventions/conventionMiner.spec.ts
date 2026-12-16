/**
 * Usage-pair mining: which calls may be mined as a pair's consequent.
 */
import { describe, it, expect } from 'vitest';
import { mineUsagePairsFromFacts, type MineCallRow, type UsagePairFuncRow } from './conventionMiner.js';
import { DEFAULT_MINING_CONFIG } from '../phase/conventionMining.js';

/** Twenty-five route handlers (above the default 20-caller floor) that all call `requireAdmin`; each also calls `extra`. */
function corpus(extra: string): { funcs: UsagePairFuncRow[]; calls: MineCallRow[] } {
  const funcs: UsagePairFuncRow[] = [{ id: 0, name: 'requireAdmin', file_path: '/p/auth.ts', line_number: 1 }];
  const calls: MineCallRow[] = [];
  for (let i = 1; i <= 25; i++) {
    funcs.push({ id: i, name: `handler${i}`, file_path: `/p/route${i}.ts`, line_number: 1 });
    calls.push({ caller_id: i, callee_name: 'requireAdmin' }, { caller_id: i, callee_name: extra });
  }
  return { funcs, calls };
}

describe('mineUsagePairsFromFacts consequents', () => {
  it('mines a named call every caller makes', () => {
    const { funcs, calls } = corpus('audit.record');
    const mined = mineUsagePairsFromFacts(funcs, calls, DEFAULT_MINING_CONFIG);
    expect(mined.some((c) => JSON.stringify(c).includes('audit.record'))).toBe(true);
  });

  it('never mines a method of a call result (`db.select().from(t)` -> `().from`)', () => {
    const { funcs, calls } = corpus('().from');
    const mined = mineUsagePairsFromFacts(funcs, calls, DEFAULT_MINING_CONFIG);
    expect(mined.some((c) => JSON.stringify(c).includes('().from'))).toBe(false);
  });
});
