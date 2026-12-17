import { describe, it, expect } from 'vitest';
import { goNolintCovers } from './goNolint.js';

describe('goNolintCovers', () => {
  const lines = [
    'a, _ := f() //nolint:errcheck // reason',
    'b, _ := f() //nolint',
    'c, _ := f() //nolint:gosec',
    '\t//nolint:errcheck,gosec // reason',
    'd, _ := f()',
    'e, _ := f() // nolinting is not a directive',
    'x := "//nolint:errcheck" // a string, then',
    'y, _ := f()',
  ];
  it.each([
    [1, true], [2, true], [3, false], [5, true], [6, false], [8, false],
  ])('line %i -> %s', (line, covered) => {
    expect(goNolintCovers(lines, line as number, 'errcheck')).toBe(covered);
  });
});
