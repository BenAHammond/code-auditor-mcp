import { describe, it, expect } from 'vitest';
import { expandUtility } from './tailwindExpander.js';
import type { TailwindThemeTokens } from '../../facts/styles.js';

/** A theme with empty scales, overridden by `scales`. */
function theme(scales: Partial<TailwindThemeTokens>): TailwindThemeTokens {
  return { colors: {}, spacing: {}, fontSize: {}, borderRadius: {}, ...scales };
}

/**
 * Regression: `shadow-*` box-shadow utilities must resolve against a boxShadow
 * scale or resolve to nothing. They must never fall through the spacing →
 * fontSize → borderRadius chain, which previously turned `shadow-md` into
 * `box-shadow: calc(var(--radius) - 2px)` — a value that appears nowhere in the
 * source as a shadow.
 */
describe('tailwindExpander — box-shadow scale isolation', () => {
  // Tokens shaped like a shadcn-style theme: no boxShadow scale, but `md` present
  // in both fontSize and borderRadius so a fallthrough would land on a value.
  const tokens = theme({ fontSize: { md: '0.875rem' }, borderRadius: { md: 'calc(var(--radius) - 2px)' } });

  it('shadow-md resolves to nothing (no boxShadow scale, no cross-scale fallthrough)', () => {
    const decls = expandUtility('shadow-md', tokens, '/x/Component.tsx', 1);
    expect(decls).toEqual([]);
  });

  it('shadow-sm resolves to nothing rather than the fontSize "sm" value', () => {
    const decls = expandUtility('shadow-sm', { ...tokens, fontSize: { sm: '0.875rem' } }, '/x/Component.tsx', 1);
    expect(decls).toEqual([]);
  });

  it('shadow-lg resolves to nothing rather than the borderRadius "lg" value', () => {
    const decls = expandUtility('shadow-lg', { ...tokens, borderRadius: { lg: '8px' } }, '/x/Component.tsx', 1);
    expect(decls).toEqual([]);
  });

});

describe('tailwindExpander — utilities whose numbers are not spacing units', () => {
  // A spacing token of 8px at key 2: a fall-through to the spacing scale would land on it.
  const tokens = theme({ spacing: { '2': '8px', '1': '4px', '10': '40px' } });
  const valueOf = (cls: string) => expandUtility(cls, tokens, '/x/Component.tsx', 1).map((d) => [d.property, d.value ?? d.rawValue]);

  it('border widths are px of the number, not the spacing scale', () => {
    const all = valueOf('border-2');
    expect(all.length).toBeGreaterThan(0);
    expect(all.every(([p, v]) => /^border-.*width$/.test(p) && v === '2px')).toBe(true);
    expect(valueOf('border-l-2')).toEqual([['border-left-width', '2px']]);
  });

  it('flex is unitless, and z-index, order, opacity, duration, scale and rotate give no px value', () => {
    expect(valueOf('flex-1')).toEqual([['flex', '1 1 0%']]);
    for (const cls of ['z-10', 'order-2', 'opacity-50', 'duration-150', 'scale-50', 'rotate-45']) {
      expect(valueOf(cls).filter(([, v]) => /px$/.test(String(v))), cls).toEqual([]);
    }
  });

  it('flex-row is a direction, not a flex value', () => {
    expect(valueOf('flex-row')).toEqual([['flex-direction', 'row']]);
  });
});

describe('tailwindExpander — per-property scale isolation', () => {
  // A theme where the same key is present in several scales, so any
  // cross-scale fallthrough lands on the wrong value. fontSize and
  // borderRadius both carry a value; spacing carries numeric keys a line-height
  // or letter-spacing utility must never borrow.
  const tokens = theme({
    spacing: { '4': '16px' },
    fontSize: { lg: '1.125rem' },
    borderRadius: { md: 'calc(var(--radius) - 2px)', lg: '8px' },
  });

  it('text-lg resolves against the fontSize scale', () => {
    const decls = expandUtility('text-lg', tokens, '/x/Component.tsx', 1);
    expect(decls.length).toBeGreaterThan(0);
    expect(decls[0].property).toBe('font-size');
    expect(decls[0].rawValue).toBe('1.125rem');
  });

  it('a font-size utility does not borrow a value from the borderRadius scale', () => {
    // fontSize has no "md" but borderRadius does. The old chain fell through
    // spacing → fontSize → borderRadius and reported borderRadius's "md" as a
    // font-size; the property must resolve to nothing instead.
    const decls = expandUtility('text-md', { ...tokens, fontSize: {} }, '/x/Component.tsx', 1);
    expect(decls).toEqual([]);
  });

  it('leading-4 resolves to nothing (no lineHeight scale, no spacing fallthrough)', () => {
    const decls = expandUtility('leading-4', tokens, '/x/Component.tsx', 1);
    expect(decls).toEqual([]);
  });

  it('tracking-wide resolves to nothing (no letterSpacing scale, no fallthrough)', () => {
    const decls = expandUtility('tracking-wide', tokens, '/x/Component.tsx', 1);
    expect(decls).toEqual([]);
  });

  it('font-sans resolves to nothing (no fontFamily scale, no fontSize fallthrough)', () => {
    const decls = expandUtility('font-sans', { ...tokens, fontSize: { ...tokens.fontSize, sans: '1rem' } }, '/x/Component.tsx', 1);
    expect(decls).toEqual([]);
  });
});
