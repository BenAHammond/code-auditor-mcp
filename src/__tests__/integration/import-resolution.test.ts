/**
 * Which file each TypeScript import specifier resolves to, shown through
 * unreferenced-module: a file that exports something and that no import
 * resolves to is flagged, so each specifier form imports a target of its own,
 * and a target goes unflagged exactly when its specifier resolved to it. A
 * decoy beside a target (a basename or prefix match, the `.ts` twin of an
 * exact `.js` hit) stays flagged when resolution does not wander onto it.
 *
 * An index file is always an entry point, so a directory import is shown
 * through a module-boundary invariant instead: its finding names the import
 * that resolved into the forbidden directory. (The invariant falls back to its
 * own relative resolution, so the aliased directory import is the one only the
 * classifier can resolve.)
 *
 * The unresolved classes (package, alias with no target, broken, virtual) are
 * not told apart here: every consumer reads only whether, and to where, an
 * import resolved.
 *
 * Integration suite — real runAudit() + WASM.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

const EXPORT = 'export const x = 1;\n';

/** Every import, from the entry module (exempt itself, as `main`). */
const MAIN_IMPORTS: ReadonlyArray<readonly [binding: string, specifier: string]> = [
  ['esm', './t/esm.js'],
  ['noext', './t/noext'],
  ['up', '../foo/bar'],
  ['exact', './t/exact.js'],
  ['jsx', './t/a.jsx'],
  ['mjs', './t/b.mjs'],
  ['cjs', './t/c.cjs'],
  ['decl', './t/decl'],
  ['both', './t/both'],
  ['query', './t/query.js?raw'],
  ['frag', './t/frag.js#frag'],
  ['aliased', '@/t/aliased'],
  ['ui', '@/ui'],
  ['tilde', '~/tilde'],
  ['local', 'pkgs/local'],
  ['missing', './missing'],
  ['dir', './t/dir'],
  ['dir2', '@/t/dir2'],
  ['react', 'react'],
  ['gone', '@/gone'],
];

/** The project. */
const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'imports', main: './lib/entry.js', types: 'types/defs.d.ts' }),
  'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['./src/*'], '~/*': ['lib/*'] } } }),
  '.codeauditor.json': JSON.stringify({ rules: [{ id: 'no-dir', kind: 'module-boundary', severity: 'severe', from: 'src/main.ts', to: 'src/t/dir*/**' }] }),
  'src/main.ts': [
    ...MAIN_IMPORTS.map(([b, s]) => `import { x as ${b} } from '${s}';`),
    '',
    '/** Every binding. */',
    `export const all = [${MAIN_IMPORTS.map(([b]) => b).join(', ')}];`,
    '',
  ].join('\n'),
  'src/t/esm.ts': EXPORT,
  'src/t/noext.ts': EXPORT,
  'foo/bar.ts': EXPORT,
  'src/t/exact.js': EXPORT,
  'src/t/exact.ts': EXPORT,
  'src/t/a.tsx': EXPORT,
  'src/t/b.mts': EXPORT,
  'src/t/c.cts': EXPORT,
  'src/t/decl.d.ts': 'export declare const x: number;\n',
  'src/t/both.ts': EXPORT,
  'src/t/both.d.ts': 'export declare const x: number;\n',
  'src/t/query.ts': EXPORT,
  'src/t/frag.ts': EXPORT,
  'src/t/aliased.ts': EXPORT,
  'src/ui.ts': EXPORT,
  'lib/tilde.ts': EXPORT,
  'pkgs/local.ts': EXPORT,
  'src/t/dir/index.ts': EXPORT,
  'src/t/dir2/index.ts': EXPORT,
  // Decoys: a basename match in another directory, and a prefix match.
  'src/other/missing.ts': EXPORT,
  'src/missing_helper.ts': EXPORT,
  // Nothing imports it.
  'src/t/orphan.ts': EXPORT,
  // A nested app whose tsconfig maps `@/*` to its own src.
  'apps/web/tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } }),
  'apps/web/src/page.ts': "import { x } from '@/view';\n\n/** The page. */\nexport const page = x;\n",
  'apps/web/src/view.ts': EXPORT,
  // A same-named target under the root alias, which the app's import must not reach.
  'src/view.ts': EXPORT,
  // Package entry points and their facades: nothing in the tree imports them.
  'lib/entry.mjs': EXPORT,
  'types/defs.js': EXPORT,
};

let dir: string;
let unreferenced: string[];
let boundary: string[];

describe('which file each import specifier resolves to', () => {
  beforeAll(async () => {
    initializeLanguages();
    await initParsers();
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ca-imports-')));
    for (const [rel, text] of Object.entries(FILES)) {
      await mkdir(join(dir, rel, '..'), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    const violations = Object.values(result.analyzerResults ?? {}).flatMap((a) => a.violations ?? []);
    const rel = (f: string): string => f.replace(`${dir}/`, '');
    unreferenced = [...new Set(violations.filter((v) => v.rule === 'unreferenced-module').map((v) => rel(v.file)))].sort();
    boundary = violations.filter((v) => v.rule === 'no-dir').map((v) => `${rel(v.file)}:${v.line}`);
  }, 180_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('flags exactly the files no specifier resolves to', () => {
    expect(unreferenced).toEqual([
      'src/missing_helper.ts',
      'src/other/missing.ts',
      'src/t/both.d.ts',
      'src/t/exact.ts',
      'src/t/orphan.ts',
      'src/view.ts',
    ]);
  });

  it('resolves `.js`/`.jsx`/`.mjs`/`.cjs` to their TypeScript files, extensionless, `../`, `?query` and `#fragment` specifiers', () => {
    for (const f of ['src/t/esm.ts', 'src/t/a.tsx', 'src/t/b.mts', 'src/t/c.cts', 'src/t/noext.ts', 'foo/bar.ts', 'src/t/query.ts', 'src/t/frag.ts']) {
      expect(unreferenced, f).not.toContain(f);
    }
  });

  it('an exact `.js` hit wins over its `.ts` twin; a `.ts` wins over its `.d.ts`; a lone `.d.ts` resolves', () => {
    expect(unreferenced).toContain('src/t/exact.ts');
    expect(unreferenced).not.toContain('src/t/exact.js');
    expect(unreferenced).not.toContain('src/t/both.ts');
    expect(unreferenced).toContain('src/t/both.d.ts');
    expect(unreferenced).not.toContain('src/t/decl.d.ts');
  });

  it('resolves tsconfig aliases (`./`- and baseUrl-rooted targets) and baseUrl bare imports; a nested tsconfig governs its own files', () => {
    for (const f of ['src/t/aliased.ts', 'src/ui.ts', 'lib/tilde.ts', 'pkgs/local.ts', 'apps/web/src/view.ts']) {
      expect(unreferenced, f).not.toContain(f);
    }
    expect(unreferenced).toContain('src/view.ts');
  });

  it('never resolves by basename or prefix', () => {
    expect(unreferenced).toEqual(expect.arrayContaining(['src/other/missing.ts', 'src/missing_helper.ts']));
  });

  it('counts the facades of package.json entry points as live', () => {
    expect(unreferenced).not.toContain('lib/entry.mjs');
    expect(unreferenced).not.toContain('types/defs.js');
  });

  it('resolves a directory import, relative or through an alias, to its index file', () => {
    const lineOf = (b: string): string => `src/main.ts:${MAIN_IMPORTS.findIndex(([n]) => n === b) + 1}`;
    expect(boundary).toEqual([lineOf('dir'), lineOf('dir2')]);
  });
});
