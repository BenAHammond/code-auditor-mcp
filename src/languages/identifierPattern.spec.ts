/**
 * Which regular expressions prove a checked value is identifier text, safe to
 * splice into SQL (Go `if !re.MatchString(x) { return … }`, TypeScript
 * `if (!/^…$/.test(x)) throw …`).
 */

import { describe, it, expect } from 'vitest';
import { admitsOnlyIdentifierText } from './identifierPattern.js';

describe('admitsOnlyIdentifierText', () => {
  it.each([
    ['^[A-Za-z_][A-Za-z0-9_$]*(\\.[A-Za-z_][A-Za-z0-9_$]*){0,2}$'],
    ['^[a-z_]+$'],
    ['^\\w+$'],
    ['^(prod|raw)_orders$'],
    ['^(?:"[^"\\\\]+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\\.(?:"[^"\\\\]+"|[A-Za-z_][A-Za-z0-9_$]*)){0,2}$'],
    ['^`[^`\\\\]+`$'],
    ['^[a-z]+(-[a-z]+)*$'],
    ['^[a-z]+-[a-z]+$'],
    ['^[a-z]+(?:[-][a-z]+)*$'],
    ['^[a-z0-9-]$'],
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
    ['^(?m)[a-z]+$', 'an inline flag can make the anchors per line'],
    ['^"[^"]+"$', 'a backslash before the closing quote escapes it where `"` delimits strings'],
    ['^"[^\\\\]+"$', 'the body can hold the quote, ending the identifier'],
    ['^"[a-z;]+"$', 'a quoted body must exclude, not list, its characters'],
    ['^"[^"\\\\]+$', 'an unclosed quote'],
    ['^[a-z0-9-]+$', 'a repeated class with `-` can match `--`, a SQL comment'],
    ['^[a-z]+(?:[a-z]|-)+$', 'a repeated group that can be `-` can match `--`'],
    ['^[a-z]+-?-[a-z]+$', 'two hyphens can meet across an optional one'],
    ['^\\-{2}$', 'an escaped hyphen matched twice'],
    ['^[0-z]+$', 'the range `0-z` also covers `;`, the backslash and the backtick'],
  ])('rejects %s (%s)', (pattern) => {
    expect(admitsOnlyIdentifierText(pattern)).toBe(false);
  });

  it('rejects the multiline flag, which anchors per line', () => {
    expect(admitsOnlyIdentifierText('^[a-z]+$', 'm')).toBe(false);
    expect(admitsOnlyIdentifierText('^[a-z]+$', 'i')).toBe(true);
  });
});
