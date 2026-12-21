/**
 * Whether a module is an entry point (loaded by a runtime or tool, so having no
 * importer is expected) and whether the import graph is known complete, for
 * `unreferenced-module` and the reachability computation. Pure functions over
 * file paths and file-imports facts.
 */

import type { FileImportsFact } from '../facts/imports.js';

// Files the framework loads directly rather than via an import from sibling
// code. Skipped when flagging unreferenced modules — a route/page/entry file
// that nothing imports is an entry point, not dead code.
const ENTRY_BASENAMES = new Set([
  'route', 'page', 'layout', 'loading', 'error', 'not-found', 'template', 'default',
  'middleware', 'instrumentation', 'server', 'client', 'cli', 'main', 'app', 'index', 'worker',
  'setup', 'seed', 'mcp',
]);

/**
 * True when the file is a framework-loaded entry point (route/page/CLI/config)
 * rather than a module imported by sibling code.
 *
 * @param fp - The file path to classify.
 * @returns `true` when the path matches an entry-point basename or directory.
 */
export function isEntryPointFile(fp: string): boolean {
  const segments = fp.replace(/\\/g, '/').split('/').filter(Boolean);
  const base = segments[segments.length - 1] ?? '';
  const stem = base.replace(/\.[^.]+$/, '');
  if (ENTRY_BASENAMES.has(stem)) return true;
  if (stem.endsWith('.config')) return true; // next.config, vite.config, tailwind.config, …
  const joined = '/' + segments.join('/') + '/';
  if (joined.includes('/app/api/') || joined.includes('/pages/api/')) return true;
  if (joined.includes('/scripts/') || joined.includes('/bin/') || joined.includes('/cmd/')) return true;
  // Cypress loads its default supportFile before every spec: e2e and component.
  if (/\/cypress\/support\/(?:e2e|component)\.[cm]?[jt]sx?\/$/.test(joined)) return true;
  return false;
}

/**
 * Whether a module is an entry point: something a runtime or tool loads directly,
 * so having no importer is expected rather than a sign of dead code. A framework or
 * script filename, a manifest-declared entry (package.json, a WoW `.toc`), or a
 * file its language's runtime starts directly (`programEntry`, set by the reader).
 *
 * @param info - The module's file-imports fact (its path and whether it is a program entry).
 * @param entrySet - The manifest-declared entry points, absolute.
 * @returns True when the module is an entry point.
 */
export function isModuleEntryPoint(
  info: Pick<FileImportsFact, 'file' | 'programEntry'>,
  entrySet: ReadonlySet<string>,
): boolean {
  return isEntryPointFile(info.file) || entrySet.has(info.file) || info.programEntry === true;
}

/**
 * True when the corpus's import graph carries at least one computed-specifier
 * dynamic import (`import(someVar)` / `require(filepath)`). Such an import cannot
 * become a resolved edge, so its target is unknown — which makes the
 * "imported by nothing" conclusion unsound for *every* module. `unreferenced-module`
 * reads this flag to withhold a dead-code finding in that case.
 */
export function hasUnresolvedDynamicImports(fileImports: readonly FileImportsFact[]): boolean {
  return fileImports.some((f) => f.unresolvedDynamicImports.length > 0);
}
