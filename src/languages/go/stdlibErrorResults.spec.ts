/**
 * The stdlib error-result table is the toolchain's word, not ours
 * (scripts/generate-go-stdlib-errors.mjs). Spot-check entries against
 * `go doc` when a Go toolchain is installed.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import table from './stdlib-error-results.json' with { type: 'json' };

function goDoc(symbol: string): string | null {
  try {
    return execFileSync('go', ['doc', symbol], { encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

const SAMPLE: Array<[string, string, number]> = [
  ['os', 'ReadFile', 2],
  ['os', 'Remove', 1],
  ['strconv', 'Atoi', 2],
  ['path/filepath', 'Abs', 2],
  ['encoding/json', 'Unmarshal', 1],
];

describe('stdlib-error-results.json', () => {
  it.each(SAMPLE)('%s.%s returns %i results, the last an error', (pkg, name, count) => {
    const functions = table.functions as Record<string, Record<string, number>>;
    expect(functions[pkg]?.[name]).toBe(count);
    const doc = goDoc(`${pkg}.${name}`);
    if (doc === null) return; // no toolchain here: the committed table stands
    const sig = doc.split('\n').find((l) => l.startsWith(`func ${name}(`)) ?? '';
    expect(sig).toMatch(/error\)?$/);
  });

  it('moves a function go doc says cannot fail to neverFail, and only those', () => {
    const t = table as unknown as { functions: Record<string, Record<string, number>>; neverFail: Record<string, string[]> };
    expect(t.neverFail['crypto/rand']).toContain('Read');
    expect(t.functions['crypto/rand']?.Read).toBeUndefined();
    // "always returns a non-nil error" is the opposite of never failing.
    expect(t.functions['net/http'].ListenAndServe).toBe(1);
  });

  it('lists no function whose name is unexported', () => {
    for (const fns of Object.values(table.functions as Record<string, Record<string, number>>)) {
      for (const name of Object.keys(fns)) expect(name[0]).toBe(name[0].toUpperCase());
    }
  });
});
