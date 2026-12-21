import { describe, it, expect } from 'vitest';
import { judgeQuerySecurity } from './querySecurity.js';
import type { QuerySqlEvidence } from '../facts/dataAccess.js';

const none: QuerySqlEvidence = { boundByChain: false, parameterizingTag: false, unprovenParts: [], siblingConstants: [] };
const risky = (parts: { text: string; escaped: boolean }[], siblingConstants: string[] = []): QuerySqlEvidence =>
  ({ ...none, unprovenParts: parts, siblingConstants });

describe('judgeQuerySecurity', () => {
  it('is parameterized when a chain, a tagged template or a learned wrapper binds the values', () => {
    const bound = { parameterized: true, injectionRisk: false, escaped: false };
    expect(judgeQuerySecurity({ ...none, boundByChain: true })).toEqual(bound);
    expect(judgeQuerySecurity({ ...none, parameterizingTag: true })).toEqual(bound);
    expect(judgeQuerySecurity(risky([{ text: 'id', escaped: false }]), { boundByLearnedWrapper: true })).toEqual(bound);
  });

  it('is no risk when no value part is unproven', () => {
    expect(judgeQuerySecurity(none)).toEqual({ parameterized: false, injectionRisk: false, escaped: false });
  });

  it('is a risk when a value part is unproven, escaped only when every part is quote-escaped', () => {
    expect(judgeQuerySecurity(risky([{ text: 'a', escaped: true }, { text: 'b', escaped: false }])))
      .toEqual({ parameterized: false, injectionRisk: true, escaped: false });
    expect(judgeQuerySecurity(risky([{ text: 'a', escaped: true }, { text: 'b', escaped: true }])))
      .toEqual({ parameterized: false, injectionRisk: true, escaped: true });
  });

  it('clears the risk when another file settles the parts, asking with the names they rest on', () => {
    const asked: (readonly string[])[] = [];
    const verdict = judgeQuerySecurity(risky([{ text: 'table', escaped: false }], ['TableName']), {
      settledElsewhere: (names) => { asked.push(names); return true; },
    });
    expect(verdict).toEqual({ parameterized: false, injectionRisk: false, escaped: false });
    expect(asked).toEqual([['TableName']]);
  });

  it('asks no other file when there is no risk to settle', () => {
    let asked = false;
    judgeQuerySecurity({ ...none, boundByChain: true }, { settledElsewhere: () => { asked = true; return true; } });
    judgeQuerySecurity(none, { settledElsewhere: () => { asked = true; return true; } });
    expect(asked).toBe(false);
  });
});
