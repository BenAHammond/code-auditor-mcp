/**
 * token-bypass: a declaration whose value duplicates a design token's value.
 * A `var(--x)` value is itself a token reference, and an alias token
 * (`--alias: var(--base)`) holds no raw value a declaration could duplicate.
 */
import { describe, it, expect } from 'vitest';
import { buildTokenValueMap, matchBypassToken, type StyleDeclRow } from './styles.js';
import { analyzeStyles } from '../runner.js';
import { nearestScaleText } from '../../analyzers/universal/styleScale.js';
import type { StylesDeclaration, StylesToken } from '../../facts/styles.js';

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
    expect([...buildTokenValueMap(TOKENS).values()].flat().map((t) => t.name)).toEqual(['--base']);
  });
});

describe('off-scale — declarations that reference a token', () => {
  const scale: StylesToken[] = ['4px', '8px', '12px', '16px', '20px'].map((value, i) => ({
    name: `spacing.${i + 1}`, value, filePath: 'tailwind.config.js', mechanism: 'tailwind-theme',
  }));
  /** Twenty `margin` declarations of `value` (above the usage floor), each with `tokenRef`. */
  const margins = (value: string, tokenRef: string | null): StylesDeclaration[] =>
    Array.from({ length: 20 }, (_, i) => ({
      property: 'margin', rawValue: value, normalizedValue: null, mechanism: 'tailwind',
      filePath: 'src/Card.tsx', line: i + 1, context: null, variantContext: null, tokenRef,
    }));
  const offScale = async (decls: StylesDeclaration[]) =>
    (await analyzeStyles([{ declarations: decls, tokens: scale, classUsage: [] }], {})).filter((f) => f.ruleId === 'styles/off-scale');

  it('does not report a value that references a theme token', async () => {
    expect(await offScale(margins('13px', 'spacing.13'))).toEqual([]);
  });

  it('still reports the same raw value with no token reference', async () => {
    expect((await offScale(margins('13px', null))).length).toBe(20);
  });
});

describe('mechanism-fragmentation — declarations that reference a token', () => {
  /** `padding-top: 8px` once per mechanism; the tailwind one optionally references a token. */
  const decls = (tailwindRef: string | null): StylesDeclaration[] =>
    (['css', 'inline', 'tailwind'] as const).map((mechanism, i) => ({
      property: 'padding-top', rawValue: '8px', normalizedValue: null, mechanism,
      filePath: 'src/Card.tsx', line: i + 1, context: null, variantContext: null,
      tokenRef: mechanism === 'tailwind' ? tailwindRef : null,
    }));
  const fragmentation = async (d: StylesDeclaration[]) =>
    (await analyzeStyles([{ declarations: d, tokens: [], classUsage: [] }], {})).filter((f) => f.ruleId === 'styles/mechanism-fragmentation');

  it('does not count a token-referencing declaration as a fragmenting mechanism', async () => {
    expect(await fragmentation(decls('spacing.2'))).toEqual([]);
  });

  it('still reports the value set raw through three mechanisms', async () => {
    expect((await fragmentation(decls(null))).length).toBe(1);
  });

  it('names the value in its normalized form and where each mechanism sets it', async () => {
    const at = (mechanism: 'css' | 'inline' | 'tailwind', rawValue: string, filePath: string, line: number): StylesDeclaration => ({
      property: 'height', rawValue, normalizedValue: { type: 'length', value: 24, unit: 'px' }, mechanism, filePath, line, context: null, variantContext: null, tokenRef: null,
    });
    const [f] = await fragmentation([
      at('inline', '24', 'src/viz/Avatar.tsx', 316),
      at('css', '24px', 'src/styles/app.css', 40),
      at('tailwind', '24px', 'src/viz/Badge.tsx', 12),
      at('inline', '24', 'src/viz/Other.tsx', 9),
    ]);
    expect(f.message).toBe('Mechanism fragmentation: "height: 24px" is applied through 3 mechanisms (inline 2, css 1, tailwind 1).');
    expect(f.resolution?.summary).toContain('Pick one mechanism for "height: 24px"');
    expect(f.resolution?.summary).toContain('dismiss this finding with that reason');
  });

  it('names each count and anchors at the odd mechanism out, saying where to move it', async () => {
    const at = (mechanism: 'css' | 'inline' | 'tailwind', filePath: string, line: number): StylesDeclaration => ({
      property: 'display', rawValue: 'flex', normalizedValue: null, mechanism, filePath, line, context: null, variantContext: null, tokenRef: null,
    });
    const [f] = await fragmentation([
      ...Array.from({ length: 5 }, (_, i) => at('css', 'src/styles/app.css', i + 1)),
      ...Array.from({ length: 7 }, (_, i) => at('tailwind', 'src/viz/Panel.tsx', i + 1)),
      at('inline', 'src/viz/Modal.tsx', 867),
    ]);
    expect(f.message).toBe('Mechanism fragmentation: "display: flex" is applied through 3 mechanisms (tailwind 7, css 5, inline 1).');
    expect(f.file).toBe('src/viz/Modal.tsx');
    expect(f.line).toBe(867);
    expect(f.resolution?.summary).toContain('Write the inline use (viz/Modal.tsx:867) through tailwind, as the other 7 are.');
  });
});

describe('off-scale — which tokens make the declared scale', () => {
  const cssToken = (name: string, value: string): StylesToken => ({ name, value, filePath: 'src/global.css', mechanism: 'css-custom-property' });
  const rawMargins = (value: string): StylesDeclaration[] =>
    Array.from({ length: 20 }, (_, i) => ({
      property: 'margin', rawValue: value, normalizedValue: null, mechanism: 'css',
      filePath: 'src/app.css', line: i + 1, context: null, variantContext: null, tokenRef: null,
    }));
  const offScale = async (tokens: StylesToken[], value: string) =>
    (await analyzeStyles([{ declarations: rawMargins(value), tokens, classUsage: [] }], {})).filter((f) => f.ruleId === 'styles/off-scale');

  it('named component sizes are not a scale', async () => {
    const found = await offScale([cssToken('--spacing-app-tabs', '41px'), cssToken('--spacing-app-header', '3.5rem')], '8px');
    expect(found.filter((f) => /41px|56px/.test(f.message))).toEqual([]);
  });

  it('a scale of numbered steps still judges, naming the nearest steps', async () => {
    const steps = ['4px', '8px', '12px', '16px', '20px'].map((v, i) => cssToken(`--space-${i + 1}`, v));
    const found = await offScale(steps, '13px');
    expect(found.length).toBe(20);
    expect(found[0].message).toContain('Nearest scale values: 12px or 16px');
  });

  it('a value equal to a named spacing token is the project\'s own, not off the scale', async () => {
    const steps = ['4px', '8px', '12px', '16px'].map((v, i) => cssToken(`--space-${i + 1}`, v));
    const tokens = [...steps, cssToken('--space-gap', '3px')];
    expect(await offScale(tokens, '3px')).toEqual([]);
    const off = await offScale(tokens, '5px');
    expect(off.length).toBe(20);
    expect(off[0].message).toContain('Nearest scale values: 4px or 8px');
  });

  it('a typography scale named by role is a scale: its sizes are on it', async () => {
    const sizes = [['caption', '0.75rem'], ['small', '0.8125rem'], ['body', '0.9375rem'], ['title', '1.1875rem']]
      .map(([n, v]) => cssToken(`--text-${n}`, v));
    const fontSizes = (value: string): StylesDeclaration[] => rawMargins(value).map((d) => ({ ...d, property: 'font-size' }));
    const judge = async (value: string) => (await analyzeStyles([{ declarations: fontSizes(value), tokens: sizes, classUsage: [] }], {}))
      .filter((f) => f.ruleId === 'styles/off-scale');
    expect(await judge('12px')).toEqual([]);
    expect(await judge('13px')).toEqual([]);
    const off = await judge('14px');
    expect(off.length).toBe(20);
    expect(off[0].message).toContain('Nearest scale values: 13px or 15px');
  });
});

describe('off-scale — where the value sits on the scale', () => {
  it('names the values either side, or the end it lies beyond, never one value twice', () => {
    expect(nearestScaleText(13, [12, 16])).toBe('Nearest scale values: 12px or 16px.');
    expect(nearestScaleText(20, [12, 16])).toBe('It is above the largest scale value, 16px.');
    expect(nearestScaleText(2, [4, 8])).toBe('It is below the smallest scale value, 4px.');
    expect(nearestScaleText(5, [])).toBe('The scale declares no values.');
  });
});

/** A raw declaration of `property` in a stylesheet. */
function decl(property: string, raw: string): StyleDeclRow {
  return { property, raw_value: raw, normalized_value: null, mechanism: 'css', file_path: 'src/page.css', line: 1, context: null, token_ref: null };
}

/** The token a raw `property: raw` bypasses, given `tokens`. */
const bypassed = (tokens: Array<[string, string]>, property: string, raw: string) =>
  matchBypassToken(
    decl(property, raw),
    buildTokenValueMap(tokens.map(([name, value]) => ({ name, value, file_path: 'src/tokens.css', mechanism: 'css-custom-property' })) as TokenRows),
    new Set(),
    new Set(),
  )?.name ?? null;

describe('token-bypass — the token named fits the property', () => {
  it('token of another kind not named: a padding token is not what a border-radius bypassed', () => {
    expect(bypassed([['--row-pad-x', '9px']], 'border-radius', '9px')).toBeNull();
  });

  it('token of the property\'s kind still named, when another kind holds the same value', () => {
    expect(bypassed([['--row-pad-x', '9px'], ['--radius-control', '9px']], 'border-radius', '9px')).toBe('--radius-control');
  });

  it('a border width names the width token, not a radius of the same value', () => {
    expect(bypassed([['--girder-width', '4px'], ['--radius-sm', '4px']], 'border-left-width', '4px')).toBe('--girder-width');
  });

  it('a JSX camelCase property has the same kind as its CSS name', () => {
    expect(bypassed([['--space-page', '24px'], ['--row-height', '24px']], 'marginTop', '24px')).toBe('--space-page');
  });

  it('token of unknown kind still matched', () => {
    expect(bypassed([['--brand', '#123456']], 'color', '#123456')).toBe('--brand');
  });
});

describe('token-bypass says what to write instead', () => {
  it('names `var(--x)` as the replacement, and the dismiss path for a coincidence', async () => {
    const { initializeLanguages, initParsers } = await import('../../languages/index.js');
    const { runStylesSlice } = await import('../runner.js');
    initializeLanguages();
    await initParsers();
    const findings = (await runStylesSlice([
      { path: '/p/src/tokens.css', content: ':root { --radius-card: 9px; }\n' },
      { path: '/p/src/page.css', content: '.box { border-radius: 9px; }\n' },
    ], '/p')).filter((f) => f.ruleId === 'styles/token-bypass');
    expect(findings).toHaveLength(1);
    expect(findings[0].message).toContain('"9px" for "border-radius"');
    expect(findings[0].resolution?.summary).toContain('Replace "9px" with `var(--radius-card)`');
    expect(findings[0].resolution?.summary).toContain('dismiss this finding with that reason');
  });
});
