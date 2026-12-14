/**
 * Go module resolution: a Go import names a package directory under a module,
 * so it resolves to every `.go` file in that directory.
 */
import { describe, it, expect } from 'vitest';
import { parseGoModulePath, readGoModules, resolveGoImport } from './goModules.js';
import { computeReachability, isModuleEntryPoint } from '../../phase/reachability.js';
import type { FileImportsFact } from '../../phase/types.js';

const STORE_A = '/r/pkg/store/a.go';
const STORE_B = '/r/pkg/store/b.go';
const MAIN = '/r/main.go';

describe('parseGoModulePath', () => {
  it('reads plain, quoted and commented module directives', () => {
    expect(parseGoModulePath('module example.com/app\n\ngo 1.22\n')).toBe('example.com/app');
    expect(parseGoModulePath('// header\nmodule "example.com/q" // note\n')).toBe('example.com/q');
    expect(parseGoModulePath('go 1.22\n')).toBeNull();
  });
});

describe('readGoModules', () => {
  const files: Record<string, string> = {
    '/r/go.mod': 'module example.com/app\n',
    '/r/tools/go.mod': 'module example.com/app/tools\n',
  };
  const read = (p: string) => files[p] ?? null;

  it('finds the nearest go.mod above each Go directory, nested modules included', () => {
    const mods = readGoModules('/r', [MAIN, '/r/pkg/a/a.go', '/r/tools/gen/gen.go'], read);
    expect(mods.map((m) => [m.dir, m.path]).sort()).toEqual([
      ['/r', 'example.com/app'],
      ['/r/tools', 'example.com/app/tools'],
    ]);
  });

  it('never walks above the project root, and a tree with no Go files reads nothing', () => {
    expect(readGoModules('/r/sub', ['/r/sub/x.go'], (p) => (p === '/r/go.mod' ? 'module m\n' : null))).toEqual([]);
    expect(readGoModules('/r', ['/r/a.ts'], read)).toEqual([]);
  });
});

describe('resolveGoImport', () => {
  const modules = [
    { dir: '/r', path: 'example.com/app' },
    { dir: '/r/tools', path: 'example.com/app/tools' },
  ];
  const byDir = new Map([
    ['/r/pkg/store', [STORE_A, STORE_B]],
    ['/r/tools/gen', ['/r/tools/gen/gen.go']],
  ]);

  it('resolves an in-module import to every file of the package', () => {
    expect(resolveGoImport('example.com/app/pkg/store', modules, byDir)).toEqual([STORE_A, STORE_B]);
  });

  it('prefers the longest module path (nested module)', () => {
    expect(resolveGoImport('example.com/app/tools/gen', modules, byDir)).toEqual(['/r/tools/gen/gen.go']);
  });

  it('resolves stdlib, third-party and look-alike prefixes to nothing', () => {
    expect(resolveGoImport('fmt', modules, byDir)).toEqual([]);
    expect(resolveGoImport('github.com/x/y', modules, byDir)).toEqual([]);
    expect(resolveGoImport('example.com/application/pkg', modules, byDir)).toEqual([]);
  });

  it('resolves a vendored third-party import through the importer module vendor tree', () => {
    const vendored = new Map([
      ...byDir,
      ['/r/vendor/github.com/x/y', ['/r/vendor/github.com/x/y/y.go']],
      ['/r/tools/vendor/github.com/x/y', ['/r/tools/vendor/github.com/x/y/y.go']],
    ]);
    expect(resolveGoImport('github.com/x/y', modules, vendored, MAIN)).toEqual(['/r/vendor/github.com/x/y/y.go']);
    expect(resolveGoImport('github.com/x/y', modules, vendored, '/r/tools/gen/gen.go')).toEqual(['/r/tools/vendor/github.com/x/y/y.go']);
    // stdlib still resolves to nothing, vendor tree or not
    expect(resolveGoImport('fmt', modules, vendored, MAIN)).toEqual([]);
  });
});

describe('reachability over a Go module', () => {
  const main: FileImportsFact = { file: MAIN, imports: ['fmt', 'example.com/app/pkg/store'], hasExports: true, unresolvedDynamicImports: [], goPackage: 'main' };
  const a: FileImportsFact = { file: STORE_A, imports: [], hasExports: true, unresolvedDynamicImports: [], goPackage: 'store' };
  const b: FileImportsFact = { file: STORE_B, imports: [], hasExports: true, unresolvedDynamicImports: [], goPackage: 'store' };

  it('records the importer on every file of the imported package', () => {
    const reach = computeReachability([main, a, b], {
      corpusFiles: new Set([main.file, a.file, b.file]),
      virtualModules: [],
      projectRoot: '/r',
      goModules: [{ dir: '/r', path: 'example.com/app' }],
    });
    expect(reach.importersOf[STORE_A]).toEqual([MAIN]);
    expect(reach.importersOf[STORE_B]).toEqual([MAIN]);
  });

  it('treats a file in package main as an entry point', () => {
    expect(isModuleEntryPoint(main, new Set())).toBe(true);
    expect(isModuleEntryPoint(a, new Set())).toBe(false);
  });
});
