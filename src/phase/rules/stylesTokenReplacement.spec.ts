/**
 * token-bypass names the one replacement that fits where the raw value is: the
 * theme's utility class in place of a Tailwind arbitrary-value class, and
 * `theme(…)` in a stylesheet. In-memory facts through the styles rules.
 */
import { describe, it, expect } from 'vitest';
import { themeUtilityClass } from './styles.js';
import { analyzeStyles } from '../runner.js';
import { expandUtility } from '../../languages/css/tailwindExpander.js';
import type { StylesDeclaration, StylesToken } from '../../facts/styles.js';

const THEME: StylesToken[] = [
  { name: 'borderRadius.panel', value: '14px', filePath: 'tailwind.config.js', mechanism: 'tailwind-theme' },
];

/** A `border-radius: 14px` declaration, from a class or a stylesheet. */
function radius(mechanism: 'tailwind' | 'css', sourceClass?: string): StylesDeclaration {
  return {
    property: 'border-radius', rawValue: '14px', normalizedValue: { type: 'length', value: 14, unit: 'px' } as StylesDeclaration['normalizedValue'],
    mechanism, filePath: mechanism === 'css' ? 'src/card.css' : 'src/Card.tsx', line: 4, context: mechanism === 'css' ? '.card' : null,
    variantContext: null, tokenRef: null, ...(sourceClass ? { sourceClass } : {}),
  };
}

async function bypassSummary(decl: StylesDeclaration): Promise<string> {
  const findings = (await analyzeStyles([{ declarations: [decl], tokens: THEME, classUsage: [] }], {}))
    .filter((f) => f.ruleId === 'styles/token-bypass');
  expect(findings).toHaveLength(1);
  return findings[0].resolution?.summary ?? '';
}

describe('token-bypass names the replacement for where the value is', () => {
  it('in a class attribute: the theme utility class in place of the arbitrary-value class', async () => {
    const summary = await bypassSummary(radius('tailwind', 'rounded-[14px]'));
    expect(summary).toContain('Replace the class `rounded-[14px]` with `rounded-panel`');
    expect(summary).not.toContain('theme(');
  });

  it('in a stylesheet: theme(), with no utility class', async () => {
    const summary = await bypassSummary(radius('css'));
    expect(summary).toContain('Replace "14px" with `theme(borderRadius.panel)`');
    expect(summary).not.toContain('utility class');
  });

  it('the utility class keeps variants and handles DEFAULT', () => {
    expect(themeUtilityClass('hover:rounded-[14px]', 'borderRadius.panel')).toBe('hover:rounded-panel');
    expect(themeUtilityClass('bg-[#fff]', 'colors.cc.card')).toBe('bg-cc-card');
    expect(themeUtilityClass('rounded-[8px]', 'borderRadius.DEFAULT')).toBe('rounded');
    expect(themeUtilityClass('rounded-lg', 'borderRadius.panel')).toBeNull();
  });

  it('the expander records the class an arbitrary value came from', () => {
    const decls = expandUtility('md:rounded-[14px]', { colors: {}, spacing: {} } as Parameters<typeof expandUtility>[1], 'src/Card.tsx', 4);
    expect(decls.length).toBeGreaterThan(0);
    for (const d of decls) expect(d.sourceClass).toBe('md:rounded-[14px]');
  });
});

describe('token-bypass names only tokens the file\'s own package declares or references', () => {
  const appToken: StylesToken = { name: '--brand', value: '#3355ff', filePath: '/r/app/src/tokens.css', mechanism: 'css-custom-property' };
  /** A `color: #3355ff` stylesheet declaration in `file`. */
  const brandColor = (file: string): StylesDeclaration => ({
    property: 'color', rawValue: '#3355ff', normalizedValue: null,
    mechanism: 'css', filePath: file, line: 2, context: '.x', variantContext: null, tokenRef: null,
  });
  const run = async (siteRoot: string) => (await analyzeStyles([
    { declarations: [], tokens: [appToken], classUsage: [], packageRoot: '/r/app' },
    { declarations: [brandColor('/r/app/src/page.css')], tokens: [], classUsage: [], packageRoot: '/r/app' },
    { declarations: [brandColor(`${siteRoot}/memo.css`)], tokens: [], classUsage: [], packageRoot: siteRoot },
  ], {})).filter((f) => f.ruleId === 'styles/token-bypass').map((f) => f.file);

  it('a separate site in the same repo is not told to use the app\'s tokens', async () => {
    expect(await run('/r/site')).toEqual(['/r/app/src/page.css']);
  });

  it('a file in the app is still told', async () => {
    expect(await run('/r/app')).toEqual(['/r/app/src/page.css', '/r/app/memo.css']);
  });
});
