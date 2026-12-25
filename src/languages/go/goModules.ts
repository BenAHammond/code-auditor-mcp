/**
 * Go module resolution for the import graph.
 *
 * A Go import names a package — a directory under a module — never a file:
 * `import "example.com/app/pkg/store"` loads every `.go` file in
 * `<module root>/pkg/store`. The module root is the directory holding the
 * `go.mod` whose `module` directive is a prefix of the import path. Without
 * this, no Go import resolves to a corpus file, so every Go file has zero
 * importers and the reachability rules report imported packages as dead.
 */

import { isGoSourceFile } from './goFiles.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ModuleRoot } from '../../facts/graph.js';

/** A Go module: the directory containing `go.mod` and its `module` directive's path. */
export type GoModule = ModuleRoot;

/**
 * Read the `module` path from `go.mod` text. Handles the quoted form and
 * trailing comments. Returns null when there is no module directive.
 *
 * @param text - The contents of a go.mod file.
 * @returns The module path, or null.
 */
export function parseGoModulePath(text: string): string | null {
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    const m = /^module\s+("?)([^\s"]+)\1$/.exec(line);
    if (m) return m[2];
  }
  return null;
}

/**
 * The module paths a go.mod `require`s, in both the single-line and the block
 * form; `// indirect` requires included (they are still in the build list).
 *
 * @param text - The contents of a go.mod file.
 * @returns The required module paths, in file order.
 */
export function parseGoRequires(text: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (inBlock) {
      if (line === ')') inBlock = false;
      else if (line) out.push(line.split(/\s+/)[0]);
    } else if (/^require\s*\($/.test(line)) {
      inBlock = true;
    } else if (line.startsWith('require ')) {
      const mod = line.slice('require '.length).trim().split(/\s+/)[0];
      if (mod) out.push(mod);
    }
  }
  return out;
}

/**
 * Find the Go modules that own the corpus's `.go` files: for each directory
 * holding a `.go` file, walk up (not past `projectRoot`) to the nearest
 * `go.mod`. Unreadable or module-less go.mod files are skipped, so their files
 * simply resolve no imports (the pre-existing behaviour), never a wrong edge.
 *
 * @param projectRoot - The absolute project root; the walk stops there.
 * @param corpusFiles - The corpus file list (absolute paths).
 * @param readText - File reader (injectable for tests).
 * @returns The distinct modules found.
 */
export function readGoModules(
  projectRoot: string,
  corpusFiles: Iterable<string>,
  readText: (p: string) => string | null = (p) => {
    try {
      return readFileSync(p, 'utf8');
    } catch {
      return null;
    }
  },
): GoModule[] {
  if (!projectRoot) return [];
  const root = path.resolve(projectRoot);
  const goDirs = new Set<string>();
  for (const f of corpusFiles) if (isGoSourceFile(f)) goDirs.add(path.dirname(f));
  if (goDirs.size === 0) return [];

  const modules = new Map<string, GoModule>();
  const checked = new Set<string>();
  for (const start of goDirs) {
    let dir = path.resolve(start);
    while (!checked.has(dir)) {
      checked.add(dir);
      const text = readText(path.join(dir, 'go.mod'));
      const modPath = text === null ? null : parseGoModulePath(text);
      if (modPath) {
        modules.set(dir, { dir, path: modPath });
        break;
      }
      if (dir === root || !dir.startsWith(root + path.sep)) break;
      dir = path.dirname(dir);
    }
  }
  return [...modules.values()];
}

/**
 * Resolve a Go import path to the corpus files of the package it names. The
 * longest matching module path wins (nested modules). An import outside every
 * in-tree module resolves through a module's `vendor/` directory when the
 * package is vendored there (`go mod vendor`): the importer's own module's
 * vendor tree first, then any other. Stdlib and non-vendored third-party
 * imports resolve to nothing.
 *
 * @param spec - The import path, e.g. `example.com/app/pkg/store`.
 * @param modules - The corpus's Go modules.
 * @param goFilesByDir - Corpus `.go` files grouped by absolute directory.
 * @param importer - Absolute path of the importing file, to prefer its module's vendor tree.
 * @returns The absolute paths of the package's `.go` files.
 */
export function resolveGoImport(
  spec: string,
  modules: readonly GoModule[],
  goFilesByDir: ReadonlyMap<string, readonly string[]>,
  importer?: string,
): string[] {
  let best: GoModule | null = null;
  for (const m of modules) {
    if ((spec === m.path || spec.startsWith(m.path + '/')) && (!best || m.path.length > best.path.length)) best = m;
  }
  if (best) {
    const rest = spec.slice(best.path.length).replace(/^\//, '');
    const dir = rest ? path.join(best.dir, ...rest.split('/')) : best.dir;
    return [...(goFilesByDir.get(dir) ?? [])];
  }
  const owns = (m: GoModule) => !!importer && (importer === m.dir || importer.startsWith(m.dir + path.sep));
  const byPreference = [...modules].sort((a, b) => Number(owns(b)) - Number(owns(a)) || b.dir.length - a.dir.length);
  for (const m of byPreference) {
    const files = goFilesByDir.get(path.join(m.dir, 'vendor', ...spec.split('/')));
    if (files?.length) return [...files];
  }
  return [];
}

/**
 * The module paths a `go.mod` requires directly: `require x v` lines and
 * `require ( … )` blocks, minus `// indirect` entries (a transitive dependency
 * is not a driver this module opens).
 *
 * @param text - The contents of a go.mod file.
 * @returns The directly required module paths.
 */
export function goDirectRequirements(text: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const raw of text.split('\n')) {
    const indirect = /\/\/\s*indirect\b/.test(raw);
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (inBlock) {
      if (line === ')') { inBlock = false; continue; }
      const m = /^(\S+)\s+\S+/.exec(line);
      if (m && !indirect) out.push(m[1]);
      continue;
    }
    if (/^require\s*\($/.test(line)) { inBlock = true; continue; }
    const single = /^require\s+(\S+)\s+\S+/.exec(line);
    if (single && !indirect) out.push(single[1]);
  }
  return out;
}
