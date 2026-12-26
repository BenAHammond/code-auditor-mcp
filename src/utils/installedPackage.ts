/**
 * Node's lookup for an installed package, in one place: from a directory up to
 * the filesystem root, the first `node_modules/<specifier>` directory wins
 * (with or without a `package.json`: Node and TypeScript load a bare directory
 * through its index file). An audit rooted at a subdirectory, or at one package of
 * a workspace whose `node_modules` is hoisted to the workspace root, resolves a
 * bare import exactly as Node would.
 */

import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * The installed package directory for a bare specifier, or null when no
 * ancestor holds one.
 *
 * @param specifier A bare specifier (`chalk`, `@scope/pkg`, `lodash/fp`).
 * @param fromDir The directory to start from (the importing file's, or the project root).
 * @returns The package directory, or null.
 */
export function findInstalledPackage(specifier: string, fromDir: string): string | null {
  const segments = specifier.split('/');
  let dir = path.resolve(fromDir);
  for (;;) {
    const candidate = path.join(dir, 'node_modules', ...segments);
    if (isDirectory(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** The files that make a directory a project of its own: a package or module
 *  manifest of a language ecosystem (Node, Ruby, Go, Python, Rust). */
const PROJECT_MANIFESTS = ['package.json', 'Gemfile', 'go.mod', 'pyproject.toml', 'Cargo.toml'];

/** Project root by directory, for {@link projectRootOf}. */
const projectRootByDir = new Map<string, string | null>();

/**
 * The directory of the nearest project manifest above a file (package.json,
 * Gemfile, go.mod, pyproject.toml or Cargo.toml), cached by directory: the
 * project the file belongs to, or null when none. A Jekyll site with its own
 * Gemfile under a repo whose root has a package.json is a project of its own.
 *
 * @param file The file's path.
 * @returns The project directory, or null.
 */
export function projectRootOf(file: string): string | null {
  const start = path.dirname(path.resolve(file));
  const cached = projectRootByDir.get(start);
  if (cached !== undefined) return cached;
  let root: string | null = null;
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (PROJECT_MANIFESTS.some((m) => existsSync(path.join(dir, m)))) { root = dir; break; }
    if (path.dirname(dir) === dir) break;
  }
  projectRootByDir.set(start, root);
  return root;
}

/** Package root by directory, for {@link packageRootOf}. */
const packageRootByDir = new Map<string, string | null>();

/**
 * The directory of the nearest `package.json` above a file, cached by
 * directory: the package the file belongs to, or null when none.
 *
 * @param file The file's path.
 * @returns The package directory, or null.
 */
export function packageRootOf(file: string): string | null {
  const dir = path.dirname(path.resolve(file));
  let root = packageRootByDir.get(dir);
  if (root === undefined) {
    const manifest = nearestPackageJson(dir);
    root = manifest ? path.dirname(manifest) : null;
    packageRootByDir.set(dir, root);
  }
  return root;
}

/**
 * The project root and every package directory under it that owns a corpus
 * file (a workspace's packages).
 *
 * @param projectRoot The project root.
 * @param corpusFiles The corpus files (absolute paths).
 * @returns The directories, the root first.
 */
export function packageDirsOf(projectRoot: string, corpusFiles: readonly string[]): string[] {
  const root = path.resolve(projectRoot);
  const dirs = new Set<string>([root]);
  for (const file of corpusFiles) {
    const dir = packageRootOf(file);
    if (dir && dir.startsWith(root + path.sep)) dirs.add(dir);
  }
  return [...dirs];
}

/**
 * The `package.json` whose package scope a directory belongs to: the nearest
 * one from `fromDir` up to the filesystem root (Node's package scope). An
 * audit of `src/` belongs to the project's `package.json` one level up.
 *
 * @param fromDir The directory to start from.
 * @returns The path of the nearest `package.json`, or null when none exists.
 */
export function nearestPackageJson(fromDir: string): string | null {
  let dir = path.resolve(fromDir);
  for (;;) {
    const candidate = path.join(dir, 'package.json');
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
