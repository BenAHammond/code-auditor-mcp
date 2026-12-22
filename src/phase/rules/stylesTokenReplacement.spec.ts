/**
 * token-bypass names the one replacement that fits where the raw value is: the
 * theme's utility class in place of a Tailwind arbitrary-value class, and
 * `theme(…)` in a stylesheet. In-memory facts through the styles rules.
 */
import { describe, it, expect } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { themeUtilityClass } from './styles.js';
import { analyzeStyles, buildStyleDeclarations } from '../runner.js';
import { tailwindThemeFragment } from '../phaseModel.js';
import { initializeLanguages, initParsers } from '../../languages/index.js';

let parsersReady: Promise<void> | null = null;
/** Registers the languages and loads their grammars, once per file. */
const initParsersOnce = () => (parsersReady ??= (async () => { initializeLanguages(); await initParsers(); })());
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

describe('a Tailwind theme declared in a package is offered to that package\'s classes', () => {
  const ROOT = '/tw-repo';
  const THEME_CSS = '@import "tailwindcss";\n@theme {\n  --radius-panel: 14px;\n}\n';
  const CARD = 'export const Card = () => <div className="overflow-hidden rounded-[14px] border">x</div>;\n';

  it('the theme fragment carries the package of the stylesheet that declares it', async () => {
    mkdirSync(`${ROOT}/frontend/src`, { recursive: true });
    writeFileSync(`${ROOT}/frontend/package.json`, '{"name":"frontend"}');
    writeFileSync(`${ROOT}/frontend/src/index.css`, THEME_CSS);
    expect(tailwindThemeFragment(ROOT)?.packageRoot).toBe(`${ROOT}/frontend`);
  });

  it('an arbitrary-value class in that package is told the theme utility class', async () => {
    await initParsersOnce();
    const files = [
      { path: `${ROOT}/frontend/src/index.css`, content: THEME_CSS },
      { path: `${ROOT}/frontend/src/Card.tsx`, content: CARD },
    ];
    const facts = await buildStyleDeclarations(files, ROOT);
    const theme = tailwindThemeFragment(ROOT);
    const found = (await analyzeStyles([...facts, ...(theme ? [theme] : [])], {}))
      .filter((f) => f.ruleId === 'styles/token-bypass' && f.file.endsWith('Card.tsx'));
    expect(found).toHaveLength(1);
    expect(found[0].resolution?.summary).toContain('Replace the class `rounded-[14px]` with `rounded-panel`');
  });
});

describe('an arbitrary-value class matching a CSS variable with no utility', () => {
  it('is told the whole class with var() inside its brackets', async () => {
    const token: StylesToken = { name: '--text-meta--line-height', value: '1.4', filePath: 'src/tokens.css', mechanism: 'css-custom-property' };
    const decl: StylesDeclaration = {
      property: 'line-height', rawValue: '1.4', normalizedValue: null, mechanism: 'tailwind',
      filePath: 'src/Row.tsx', line: 3, context: null, variantContext: null, tokenRef: null, sourceClass: 'leading-[1.4]',
    };
    const found = (await analyzeStyles([{ declarations: [decl], tokens: [token], classUsage: [] }], {}))
      .filter((f) => f.ruleId === 'styles/token-bypass');
    expect(found).toHaveLength(1);
    expect(found[0].resolution?.summary).toContain('Replace the class `leading-[1.4]` with `leading-[var(--text-meta--line-height)]`');
  });
});
