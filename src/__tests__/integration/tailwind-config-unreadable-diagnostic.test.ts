/**
 * Spec 61 R3.4 — a Tailwind config that exists but cannot be read without
 * executing it (here, a factory call) leaves the style facts without its theme.
 * The audit says so once, as a `cannot-fire` diagnostic naming the config,
 * rather than treating the project as having no Tailwind theme.
 *
 * Spec 22 R1.3 — likewise, when Tailwind is present on disk but cannot be
 * compiled (not installed), styles/undefined-class cannot tell a Tailwind
 * utility from a missing class: it reports `undefined-class-disabled` and
 * raises no undefined-class finding.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** A component using one utility class, so the style facts are read. */
const TSX = [
  '/** A card. */',
  'export function Card() {',
  '  return <div className="p-4">card</div>;',
  '}',
].join('\n');

/** Each config's `cannot-fire` diagnostics from a full audit. */
async function tailwindGaps(config: string): Promise<Array<{ kind: string; message: string; file?: string }>> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-tw-gap-'));
  try {
    await writeFile(join(dir, 'card.tsx'), TSX);
    await writeFile(join(dir, 'tailwind.config.js'), config);
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'tw-gap', devDependencies: { tailwindcss: '3' } }));
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    return ((result.metadata?.diagnostics ?? []) as Array<{ kind: string; message: string; file?: string }>)
      .filter((d) => d.kind === 'cannot-fire' && d.message.includes('Tailwind config'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('a Tailwind config the audit cannot read statically', () => {
  it('is reported once as a cannot-fire diagnostic naming the config', async () => {
    const gaps = await tailwindGaps('module.exports = makeConfig({ theme: { colors: { brand: "#123456" } } });\n');
    expect(gaps).toHaveLength(1);
    expect(gaps[0].message).toContain('could not be read statically');
    expect(gaps[0].file).toMatch(/tailwind\.config\.js$/);
  });

  it('a plain object config raises no such diagnostic', async () => {
    expect(await tailwindGaps('module.exports = { theme: { colors: { brand: "#123456" } } };\n')).toEqual([]);
  });
});

/** The theme every readable form below declares: one border radius token. */
const PANEL_THEME = "{ content: ['./src/**/*.tsx'], theme: { extend: { borderRadius: { panel: '14px' } } } }";

/** A config file's Tailwind diagnostics and token-bypass messages from a full audit. */
async function readConfig(name: string, config: string): Promise<{ gaps: string[]; bypass: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-tw-form-'));
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'tw-form', devDependencies: { tailwindcss: '3' } }));
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'Card.tsx'), 'export const Card = () => <div className="overflow-hidden rounded-[14px] border">x</div>;\n');
    await writeFile(join(dir, name), config);
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    const gaps = ((result.metadata?.diagnostics ?? []) as Array<{ kind: string; message: string }>)
      .filter((d) => d.kind === 'cannot-fire' && d.message.includes('Tailwind config')).map((d) => d.message);
    const bypass = Object.values(result.analyzerResults ?? {})
      .flatMap((a) => a.violations ?? []).filter((v) => v.rule === 'styles/token-bypass').map((v) => v.message);
    return { gaps, bypass };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('every export and expression form a Tailwind config is read in', () => {
  it.each([
    ['CommonJS module.exports', 'tailwind.config.js', `module.exports = ${PANEL_THEME};\n`],
    ['export default of the object', 'tailwind.config.js', `export default ${PANEL_THEME};\n`],
    ['export default of a same-file const', 'tailwind.config.js', `const config = ${PANEL_THEME};\nexport default config;\n`],
    ['a named `config` export', 'tailwind.config.js', `export const config = ${PANEL_THEME};\n`],
    ['a .cjs config', 'tailwind.config.cjs', `module.exports = ${PANEL_THEME};\n`],
    ['a .mjs config', 'tailwind.config.mjs', `export default ${PANEL_THEME};\n`],
    ['a value spread from a same-file const', 'tailwind.config.js',
      "const radius = { panel: '14px' };\nmodule.exports = { content: ['./src/**/*.tsx'], theme: { extend: { borderRadius: { ...radius } } } };\n"],
    ['a value held in a same-file const', 'tailwind.config.js',
      "const panel = '14px';\nmodule.exports = { content: ['./src/**/*.tsx'], theme: { extend: { borderRadius: { panel } } } };\n".replace('{ panel }', '{ panel: panel }')],
    ['a template literal with no substitution, beside primitives', 'tailwind.config.js',
      "module.exports = { important: false, darkMode: null, content: ['./src/**/*.tsx'], theme: { extend: { zIndex: { top: 50 }, borderRadius: { panel: `14px` } } } };\n"],
  ])('%s: the theme is read, so the raw value is matched to its token', async (_form, name, config) => {
    const { gaps, bypass } = await readConfig(name, config);
    expect(gaps).toEqual([]);
    expect(bypass.join('\n')).toContain('matches design token "borderRadius.panel"');
  });

  it.each([
    ['a factory call', 'module.exports = makeConfig({ theme: {} });\n', 'call-expression'],
    ['require() of another file', "module.exports = require('./base.config.js');\n", 'call-expression'],
    ['a spread of an imported value', "import base from './base.config.js';\nexport default { ...base };\n", 'imported-spread'],
    ['a computed key', "module.exports = { ['theme']: { extend: {} } };\n", 'computed-key'],
    ['a function export', 'module.exports = () => ({ theme: {} });\n', 'function-value'],
    ['an interpolated template', "const px = 14;\nmodule.exports = { theme: { extend: { borderRadius: { panel: `${px}px` } } } };\n", 'template-substitution'],
    ['no export at all', 'const unused = { theme: {} };\n', 'dynamic-export'],
    ['a syntax error', 'module.exports = { theme: {\n', 'parse-error'],
  ])('%s: one diagnostic names why the config cannot be read', async (_form, config, reason) => {
    const { gaps } = await readConfig('tailwind.config.js', config);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain(`could not be read statically: ${reason}`);
  });
});

describe('Tailwind present but not installed', () => {
  it('reports undefined-class-disabled and no undefined-class finding', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ca-tw-disabled-'));
    try {
      await writeFile(join(dir, 'card.tsx'), TSX.replace('p-4', 'bg-primary'));
      await writeFile(join(dir, 'global.css'), '@theme {\n  --color-primary: #000000;\n}\n');
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'tw-disabled' }));
      const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
      const disabled = ((result.metadata?.diagnostics ?? []) as Array<{ kind: string; message: string }>)
        .filter((d) => d.kind === 'undefined-class-disabled');
      expect(disabled).toHaveLength(1);
      expect(disabled[0].message).toContain('undefined-class detection skipped');
      expect((disabled[0] as { file?: string }).file).toMatch(/global\.css$/);
      const undefinedClass = Object.values(result.analyzerResults ?? {})
        .flatMap((a) => a.violations ?? []).filter((v) => v.rule === 'styles/undefined-class');
      expect(undefinedClass).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
