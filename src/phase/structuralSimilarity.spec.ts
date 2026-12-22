/**
 * `dry/structural-similarity` reports a duplication once per copy: a block
 * similar to several earlier blocks is one finding against the earliest, not one
 * per pair (N copies used to emit N(N-1)/2 findings).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runDrySlice } from './runner.js';

// Near copies: each adds one check, so none is an exact (dry/duplicate) copy.
const copy = (name: string, field: string, extra: string): string => `
function ${name}(input) {
  const value = input.${field}.trim();
  if (value.length === 0) throw new Error('empty ${field}');
  if (value.length > 64) throw new Error('long ${field}');
  if (value.startsWith('.')) throw new Error('dot ${field}');${extra}
  if (value.endsWith('.')) throw new Error('end ${field}');
  if (value.includes('..')) throw new Error('dots ${field}');
  return value.toLowerCase();
}
`;

describe('dry/structural-similarity — one finding per copy', () => {
  beforeAll(async () => { initializeLanguages(); await initParsers(); });

  it('reports the second and third of three similar functions once each', async () => {
    const content = copy('cleanName', 'name', '')
      + copy('cleanCity', 'city', "\n  if (value.includes(' ')) throw new Error('space');")
      + copy('cleanTag', 'tag', "\n  if (value.includes('#')) throw new Error('hash');");
    const findings = (await runDrySlice([{ path: '/p/clean.ts', content }], { minLineThreshold: 5 }))
      .filter((f) => f.ruleId === 'dry/structural-similarity');
    expect(findings.map((f) => f.line)).toEqual([12, 23]);
    expect(findings[1].message).toContain('First occurrence at /p/clean.ts:2');
    expect(findings[1].message).toContain('and 1 more similar block');
  });

  it('says what to do: extract the shared steps, passing what differs, or dismiss with a reason', async () => {
    const content = copy('cleanName', 'name', '') + copy('cleanCity', 'city', "\n  if (value.includes(' ')) throw new Error('space');");
    const [finding] = (await runDrySlice([{ path: '/p/clean.ts', content }], { minLineThreshold: 5 }))
      .filter((f) => f.ruleId === 'dry/structural-similarity');
    const summary = finding.resolution?.summary ?? '';
    expect(summary).toContain('repeats the steps of the one at /p/clean.ts:2');
    expect(summary).toContain('pass what differs');
    expect(summary).toContain('code-audit dismiss <fingerprint> --reason');
    expect(finding.resolution?.files).toEqual(['/p/clean.ts', '/p/clean.ts']);
  });
});
