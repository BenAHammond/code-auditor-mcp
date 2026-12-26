/**
 * What each Tailwind utility class expands to, end to end: a project whose
 * Tailwind config declares a theme, a no-raw-values invariant over every
 * property a class can set, and one element per class. Each finding names a
 * declaration the class expanded to that carries no theme token, so a class's
 * findings are its raw declarations, and a class resolving to a theme token
 * (or to nothing) raises none.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join, basename } from 'path';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { runCliInProcess, type CliResult } from '../../../test/hermetic/cli.js';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** A theme where one key sits in several scales, so a cross-scale fall-through lands on a value. */
const CONFIG = `module.exports = {
  content: ['./src/**/*.tsx'],
  theme: {
    colors: { 'red-500': '#ef4444', 'cc-line': '#e6e9f2' },
    spacing: { '1': '4px', '2': '8px', '4': '16px', '10': '40px' },
    fontSize: { sm: '0.875rem', lg: '1.125rem', sans: '1rem' },
    borderRadius: { md: 'calc(var(--radius) - 2px)', lg: '8px' },
  },
};
`;

/** Every property a class below can set. */
const PROPERTIES = [
  'padding', 'margin', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'width', 'height', 'z-index', 'opacity', 'order', 'flex', 'flex-direction', 'transition-duration', 'scale', 'rotate', 'transform',
  'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width', 'border-width',
  'border-top-left-radius', 'border-top-right-radius', 'border-radius', 'box-shadow', 'font-size', 'line-height', 'letter-spacing',
  'font-family', 'color', 'background-color', 'border-color', 'pointer-events', 'place-items',
];

/** The classes, one per line of the component. */
const CLASSES = [
  'shadow-md', 'shadow-sm', 'shadow-lg',
  'border-2', 'border-l-2', 'flex-1', 'z-10', 'order-2', 'opacity-50', 'duration-150', 'scale-50', 'rotate-45', 'flex-row',
  'text-lg', 'text-md', 'leading-4', 'tracking-wide', 'font-sans',
  'p-2', 'mt-4', 'px-2', 'ml-2', 'size-4', 'rounded-t-lg', 'mx-[3px]', 'p-[8px]', 'px-[8px]', 'ml-[8px]', 'size-[16px]', 'rounded-t-[9px]',
  'pointer-events-none', 'place-items-center', 'text-sm', 'text-red-500', 'border-red-500', 'bg-red-500', 'border-cc-line', 'rounded-lg',
  'w-1/2', 'w-full', 'h-screen', 'bg-[#e6e9f2]',
];

/** Each class's raw declarations, as sorted `property=value`, from one audit. */
async function expansions(): Promise<Record<string, string[]>> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-tw-expand-'));
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'tw-expand', devDependencies: { tailwindcss: '3' } }));
    await writeFile(join(dir, 'tailwind.config.js'), CONFIG);
    await writeFile(join(dir, '.codeauditor.json'), JSON.stringify({
      // No `message`: the rule's own text names the property and its raw value.
      rules: [{ id: 'raw', kind: 'no-raw-values', severity: 'severe', properties: PROPERTIES }],
    }));
    await mkdir(join(dir, 'src'), { recursive: true });
    const lines = ['/** Every class on its own line. */', 'export const All = () => (', '  <>'];
    const first = lines.length + 1;
    for (const c of CLASSES) lines.push(`    <div className="${c}" />`);
    lines.push('  </>', ');', '');
    await writeFile(join(dir, 'src', 'All.tsx'), lines.join('\n'));
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    const out: Record<string, string[]> = Object.fromEntries(CLASSES.map((c) => [c, []]));
    for (const v of Object.values(result.analyzerResults ?? {}).flatMap((a) => a.violations ?? []).filter((x) => x.rule === 'raw')) {
      const m = /CSS property "([^"]+)" has raw value "([^"]*)"/.exec(v.message);
      const cls = CLASSES[(v.line ?? 0) - first];
      if (m && cls) out[cls].push(`${m[1]}=${m[2]}`);
    }
    for (const c of CLASSES) out[c].sort();
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('each Tailwind utility class expands to its declarations', () => {
  let got: Record<string, string[]>;
  beforeAll(async () => { got = await expansions(); }, 180_000);

  it.each([
    // box-shadow resolves on a boxShadow scale or to nothing; never through fontSize or borderRadius.
    ['shadow-md', []], ['shadow-sm', []], ['shadow-lg', []],
    // Numbers that are not spacing units.
    ['border-2', ['border-bottom-width=2px', 'border-left-width=2px', 'border-right-width=2px', 'border-top-width=2px']],
    ['border-l-2', ['border-left-width=2px']],
    ['flex-1', ['flex=1 1 0%']],
    ['flex-row', ['flex-direction=row']],
    ['z-10', ['z-index=10']],
    ['opacity-50', ['opacity=50%']],
    // Each property resolves on its own scale only.
    ['text-md', []], ['leading-4', []], ['tracking-wide', []], ['font-sans', []],
    // Axis and side utilities, through arbitrary values (a theme class names its token instead).
    ['p-[8px]', ['padding-bottom=8px', 'padding-left=8px', 'padding-right=8px', 'padding-top=8px']],
    ['px-[8px]', ['padding-left=8px', 'padding-right=8px']],
    ['mx-[3px]', ['margin-left=3px', 'margin-right=3px']],
    ['ml-[8px]', ['margin-left=8px']],
    ['size-[16px]', ['height=16px', 'width=16px']],
    ['rounded-t-[9px]', ['border-top-left-radius=9px', 'border-top-right-radius=9px']],
    // A class that only starts with a key letter is not that key.
    ['pointer-events-none', []], ['place-items-center', []],
    // Fractions and sizing keywords.
    ['w-1/2', ['width=50%']], ['w-full', ['width=100%']], ['h-screen', ['height=100vh']],
    // Theme classes name their token, so none is raw.
    ['p-2', []], ['mt-4', []], ['px-2', []], ['ml-2', []], ['size-4', []], ['rounded-t-lg', []], ['rounded-lg', []],
    ['text-lg', []], ['text-sm', []], ['text-red-500', []], ['border-red-500', []], ['bg-red-500', []], ['border-cc-line', []],
    // An arbitrary color names no token.
    ['bg-[#e6e9f2]', ['background-color=#e6e9f2']],
  ])('%s', (cls, want) => {
    expect(got[cls as string]).toEqual(want);
  });

  it.each(['order-2', 'duration-150', 'scale-50', 'rotate-45'])('%s is not a spacing unit: no px value', (cls) => {
    expect(got[cls].filter((d) => /px$/.test(d))).toEqual([]);
  });
});

/** A CLI run with the index under the project's own cache dir (see lua-complexity.test.ts). */
async function cli(args: string[], cwd: string): Promise<CliResult> {
  return runCliInProcess(args, {
    cwd,
    env: { CODE_AUDITOR_DATA_DIR: undefined, XDG_CACHE_HOME: join(cwd, '.ca-cache'), NO_COLOR: '1', FORCE_COLOR: '0' },
  });
}

describe('a property with no scale of its own borrows no value from another', () => {
  it('leading-4 gets no line-height from spacing 4: a 16px (or 1rem) value search finds the mt-4 file only', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-tw-scale-')));
    try {
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'tw-scale', devDependencies: { tailwindcss: '3' } }));
      writeFileSync(join(dir, 'tailwind.config.js'), CONFIG);
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'src', 'Leading.tsx'), '/** Tall lines. */\nexport const Leading = () => <p className="leading-4">x</p>;\n');
      writeFileSync(join(dir, 'src', 'Spaced.tsx'), '/** A top margin. */\nexport const Spaced = () => <p className="mt-4">x</p>;\n');
      const audit = await cli(['audit', '--path', '.', '--format', 'json', '--output', join(dir, '.ca-out')], dir);
      expect(audit.exitCode === 0 || audit.exitCode === 2, audit.stderr).toBe(true);
      const filesFor = async (query: string): Promise<string[]> => {
        const run = await cli(['search', query, '--json', '--limit', '50'], dir);
        expect(run.exitCode, run.stderr).toBe(0);
        return [...new Set((JSON.parse(run.stdout).functions as Array<{ filePath: string }>).map((f) => basename(f.filePath)))].sort();
      };
      expect(await filesFor('value:16px')).toEqual(['Spaced.tsx']);
      // A value search matches by normal form: 1rem is the same 16px length.
      expect(await filesFor('value:1rem')).toEqual(['Spaced.tsx']);
      expect(await filesFor('css:line-height')).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 180_000);
});
