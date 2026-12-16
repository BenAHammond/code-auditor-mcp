/**
 * Which regular expressions prove a checked value is identifier text, safe to
 * splice into SQL (`if !re.MatchString(x) { return … }`).
 */

import { describe, it, expect } from 'vitest';
import { admitsOnlyIdentifierText } from './goSqlSafety.js';

describe('admitsOnlyIdentifierText', () => {
  it.each([
    ['^[A-Za-z_][A-Za-z0-9_$]*(\\.[A-Za-z_][A-Za-z0-9_$]*){0,2}$'],
    ['^[a-z_]+$'],
    ['^\\w+$'],
    ['^(prod|raw)_orders$'],
  ])('admits %s', (pattern) => {
    expect(admitsOnlyIdentifierText(pattern)).toBe(true);
  });

  it.each([
    ['^a|b$', 'a top-level alternation leaves each side unanchored'],
    ['^.+$', 'an unescaped dot matches anything'],
    ['^[^;]+$', 'a negated class admits quotes and spaces'],
    ['^[a-z ]+$', 'a space separates SQL tokens'],
    ["^[a-z']+$", 'a quote ends a string literal'],
    ['[a-z]+', 'unanchored'],
    ['^[a-z]+', 'unanchored at the end'],
    ['^a,b$', 'a comma separates SQL items'],
    ['^\\s+$', 'whitespace'],
  ])('rejects %s (%s)', (pattern) => {
    expect(admitsOnlyIdentifierText(pattern)).toBe(false);
  });
});
