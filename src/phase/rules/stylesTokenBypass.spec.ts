/**
 * token-bypass: a declaration whose value duplicates a design token's value.
 * A `var(--x)` value is itself a token reference, and an alias token
 * (`--alias: var(--base)`) holds no raw value a declaration could duplicate.
 */
import { describe, it, expect } from 'vitest';
import { buildTokenValueMap, matchBypassToken, type StyleDeclRow } from './styles.js';

type TokenRows = Parameters<typeof buildTokenValueMap>[0];

const TOKENS: TokenRows = [
  { name: '--base', value: '#fff', file_path: 'src/global.css', mechanism: 'css-custom-property' },
  { name: '--alias', value: 'var(--base)', file_path: 'src/global.css', mechanism: 'css-custom-property' },
] as TokenRows;

/** A tailwind arbitrary-value declaration of `color` in a component. */
function colorDecl(raw: string): StyleDeclRow {
  return { property: 'color', raw_value: raw, normalized_value: null, mechanism: 'tailwind', file_path: 'src/Card.tsx', line: 3, context: null, token_ref: null };
}

const match = (raw: string) => matchBypassToken(colorDecl(raw), buildTokenValueMap(TOKENS), new Set(), new Set());

describe('token-bypass — var() references and alias tokens', () => {
  it('does not report a var() reference to a defined token, even when an alias is defined as it', () => {
    expect(match('var(--base)')).toBeNull();
    expect(match('var(--base, #fff)')).toBeNull();
  });

  it('still reports a raw literal, naming the token defined as that value', () => {
    expect(match('#fff')?.name).toBe('--base');
    expect(match('#FFFFFF')?.name).toBe('--base');
  });

  it('does not key alias tokens in the lookup', () => {
    expect([...buildTokenValueMap(TOKENS).values()].map((t) => t.name)).toEqual(['--base']);
  });
});
