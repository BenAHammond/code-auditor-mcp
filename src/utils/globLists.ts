/**
 * Glob-list and file-name tests over paths: pure, no disk.
 */

import path from 'path';
import picomatch from 'picomatch';
import { GLOB_OPTIONS, toPosixPath } from './globMatch.js';

/**
 * Is this file name a dotenv file: `.env`, `.env.<anything>`, or `<name>.env`?
 *
 * @param fileName A base name, not a path.
 * @returns True for a dotenv file name.
 */
export function isEnvFileName(fileName: string): boolean {
  return fileName === '.env' || fileName.startsWith('.env.') || (fileName.endsWith('.env') && fileName.length > 4);
}

const toPosix = toPosixPath;

/**
 * Compile a list of configured globs into one file-path predicate with the
 * exact semantics `filterFiles` applies to `excludePaths` (picomatch,
 * `dot: true`, matched relative to `rootDir` when given — see `filterFiles`).
 * Analyzer-level pattern lists (`analyzerConfigs.dry.excludePatterns`) use
 * this so a glob means one thing everywhere in the config.
 *
 * @param patterns - The configured globs (an empty list matches nothing).
 * @param rootDir - The project root, when known.
 * @returns A predicate that is true when a file matches any pattern.
 */
export function compileGlobList(
  patterns: readonly string[],
  rootDir?: string,
): (file: string) => boolean {
  if (patterns.length === 0) return () => false;
  const root = rootDir ? path.resolve(rootDir) : undefined;
  const matchers = patterns.map(p => globMatcher(p, root));
  return file => matchers.some(m => m(file));
}

/**
 * Compile one include/exclude glob into a file-path predicate (see
 * `filterFiles` for the root-relative rule).
 *
 * @param pattern - The configured glob.
 * @param root - The resolved scan root, when known.
 * @returns A predicate over (absolute or root-relative) file paths.
 */
export function globMatcher(pattern: string, root: string | undefined): (file: string) => boolean {
  const opts = GLOB_OPTIONS;
  if (root === undefined) {
    const m = picomatch(toPosix(pattern), opts);
    return file => m(toPosix(file));
  }
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  let relative: string | undefined;
  if (!path.isAbsolute(pattern)) relative = pattern;
  else if (pattern.startsWith(prefix)) relative = pattern.slice(prefix.length);
  if (relative === undefined) {
    const m = picomatch(toPosix(pattern), opts);
    return file => m(toPosix(path.resolve(file)));
  }
  const m = picomatch(toPosix(relative), opts);
  return file => m(toPosix(path.relative(root, path.resolve(file))));
}
