import { describe, it, expect } from 'vitest';
import { goNolintCovers, goSecurityReviewed, GOSEC_SQL_RULES } from './goNolint.js';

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

describe('goSecurityReviewed', () => {
  const at = (src: string[], line: number, rules = GOSEC_SQL_RULES) => goSecurityReviewed(src, line, rules);
  const CONCAT = 'q := a + b';

  it('reads #nosec on the line or a comment line above, bare or listing a covered rule', () => {
    expect(at(['q := a + b // #nosec G202 -- allowlisted'], 1)).toBe(true);
    expect(at(['// #nosec', CONCAT], 2)).toBe(true);
    expect(at(['// #nosec G104, G202 -- both reviewed', CONCAT], 2)).toBe(true);
    expect(at(['//#nosec G201', 'q := fmt.Sprintf(f, t)'], 2)).toBe(true);
  });

  it('does not read a #nosec listing only other rules, a look-alike word, or one inside a string', () => {
    expect(at(['// #nosec G104 -- unrelated', CONCAT], 2)).toBe(false);
    expect(at(['// #nosecret', CONCAT], 2)).toBe(false);
    expect(at(['q := "#nosec" + b'], 1)).toBe(false);
    expect(at(['x := 1 // #nosec', CONCAT], 2)).toBe(false);
  });

  it('reads //nolint:gosec as well', () => {
    expect(at(['q := a + b //nolint:gosec // allowlisted'], 1)).toBe(true);
  });
});
