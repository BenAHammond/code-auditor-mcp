/**
 * One glob-matching rule for every path test in the product.
 *
 * Dot segments match like any other, so a project checked out under a hidden
 * directory (`~/.local/src/app`) or a `.storybook/` folder is matched by
 * `**` the same as any other path. Separators are POSIX on every platform.
 * Matchers are compiled once per pattern.
 */

import path from 'node:path';
import picomatch from 'picomatch';

/** picomatch options shared by every glob in the product. */
export const GLOB_OPTIONS = { dot: true } as const;

const compiled = new Map<string, (file: string) => boolean>();

/**
 * A path with POSIX separators.
 *
 * @param p - A path in the platform's form.
 * @returns The same path with `/` separators.
 */
export function toPosixPath(p: string): string {
  return p.split(path.sep).join('/');
}

/**
 * Does a path match a glob?
 *
 * @param file - An absolute or relative path.
 * @param pattern - A picomatch glob.
 * @returns True when the path matches.
 */
export function matchesGlob(file: string, pattern: string): boolean {
  let m = compiled.get(pattern);
  if (!m) {
    m = picomatch(toPosixPath(pattern), GLOB_OPTIONS);
    compiled.set(pattern, m);
  }
  return m(toPosixPath(file));
}

/**
 * Does a path match any of several globs?
 *
 * @param file - An absolute or relative path.
 * @param patterns - Picomatch globs (an empty list matches nothing).
 * @returns True when the path matches at least one.
 */
export function matchesAnyGlob(file: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => matchesGlob(file, p));
}
