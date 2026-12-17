/**
 * Exports whose name and meaning a framework defines: Next.js loads
 * `onRequestError` from instrumentation.ts and `dynamic` from a page by name,
 * and documents what they mean. The table is generated from the framework's own
 * code (scripts/generate-framework-exports.mjs), never hand-edited.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import table from './framework-exports.json' with { type: 'json' };
import { nearestPackageJson } from '../utils/installedPackage.js';

/** One file convention: the file stems a framework loads, and their exports. */
interface FrameworkFile {
  readonly stems: readonly string[];
  /** The file lives under an `app` directory (Next's App Router). */
  readonly appDir: boolean;
  readonly exports: readonly string[];
}

/** One framework's table: its npm package and its file conventions. */
interface FrameworkTable {
  readonly source: string;
  readonly package: string;
  readonly files: readonly FrameworkFile[];
}

const FRAMEWORKS: readonly FrameworkTable[] = Object.values(table as Record<string, FrameworkTable>);

/** Each package.json path → the dependency names it declares. */
const declaredByManifest = new Map<string, ReadonlySet<string>>();

/**
 * The dependencies a package.json declares (dependencies, devDependencies and
 * peerDependencies).
 *
 * @param manifest - The package.json path.
 * @returns The declared package names; empty when it cannot be read.
 */
function declaredDependencies(manifest: string): ReadonlySet<string> {
  const cached = declaredByManifest.get(manifest);
  if (cached) return cached;
  const names = new Set<string>();
  try {
    const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, unknown>;
    for (const key of ['dependencies', 'devDependencies', 'peerDependencies']) {
      const deps = pkg[key];
      if (deps && typeof deps === 'object' && !Array.isArray(deps)) for (const name of Object.keys(deps)) names.add(name);
    }
  } catch {
    // A malformed package.json declares nothing.
  }
  declaredByManifest.set(manifest, names);
  return names;
}

/**
 * Whether a framework defines this export of this file: the file's own package
 * scope (its nearest package.json) depends on the framework, the file is one
 * the framework loads by name (its stem, and for Next's App Router an `app`
 * directory between the package root and the file), and the framework names
 * the export.
 *
 * @param file - The exporting file's path.
 * @param name - The exported name.
 * @returns true when the framework defines the name's meaning.
 */
export function isFrameworkDefinedExport(file: string, name: string): boolean {
  const manifest = nearestPackageJson(path.dirname(file));
  if (manifest === null) return false;
  const declared = declaredDependencies(manifest);
  const segments = path.relative(path.dirname(manifest), file).split(path.sep);
  const stem = (segments[segments.length - 1] ?? '').replace(/\.[^.]+$/, '');
  const inAppDir = segments.slice(0, -1).includes('app');
  return FRAMEWORKS.some((framework) =>
    declared.has(framework.package) &&
    framework.files.some((f) => f.stems.includes(stem) && (!f.appDir || inAppDir) && f.exports.includes(name)));
}
