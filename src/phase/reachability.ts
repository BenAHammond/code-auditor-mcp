/**
 * Spec 68 §8 — the corpus `reachability` processor.
 *
 * Re-homes `clIsEntryPointFile` / `clResolveImport` /
 * `clComputeReachability` (pipelineAdapters.ts) onto the `file-imports` fact.
 * Resolution goes through `classifyImportSpecifier` (relative paths, tsconfig
 * `paths` aliases, `baseUrl`), so an alias import creates a real edge and a
 * bare package import never fabricates a local one. The result is the reverse
 * import adjacency (`importersOf`) plus the package.json entry-point set — the
 * two corpus inputs `unreferenced-module` needs beyond the per-file
 * `hasExports` and the entry-point filename heuristic. There is no test-file
 * heuristic: a test file is excluded by `excludePaths` or it is analyzed.
 *
 * `classifyImportSpecifier` / `DEFAULT_VIRTUAL_MODULES` are imported (they
 * survive §15); the walk bodies and filename heuristics below are re-homed.
 */

import path from 'node:path';
import { classifyImportSpecifier, DEFAULT_VIRTUAL_MODULES } from '../graph/importClassification.js';
import { resolveLuaRequire } from '../languages/lua/luaModules.js';
import { readGoModules, resolveGoImport, type GoModule } from '../languages/go/goModules.js';
import type { ReachabilityFact, UnprovenModule } from './types.js';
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
  return false;
}

/**
 * Whether a module is an entry point: something a runtime or tool loads directly,
 * so having no importer is expected rather than a sign of dead code. A framework or
 * script filename, a manifest-declared entry (package.json, a WoW `.toc`), or a Go
 * file in `package main` (an executable, which no Go file can import).
 *
 * @param info - The module's file-imports fact (its path and Go package name).
 * @param entrySet - The manifest-declared entry points, absolute.
 * @returns True when the module is an entry point.
 */
export function isModuleEntryPoint(
  info: Pick<FileImportsFact, 'file' | 'goPackage'>,
  entrySet: ReadonlySet<string>,
): boolean {
  return isEntryPointFile(info.file) || entrySet.has(info.file) || info.goPackage === 'main';
}

/** The corpus inputs the reachability computation needs (mirrors ClReachabilityOptions). */
export interface ReachabilityOptions {
  /** Full corpus file set (unfiltered discovery list) for alias resolution. */
  corpusFiles: ReadonlySet<string>;
  /** Virtual-module specifiers (exact match). */
  virtualModules: readonly string[];
  /** tsconfig `paths` + `baseUrl` for `@/` alias resolution. */
  tsconfigAliases?: {
    pathPatterns?: readonly string[];
    paths?: Readonly<Record<string, readonly string[]>>;
    baseUrl?: string;
  };
  /** Absolute paths reachable only through a manifest — package.json entries and
   *  the Lua files a WoW addon's `.toc` loads (entry points). */
  packageEntryPoints?: ReadonlySet<string>;
  /** Absolute project root. */
  projectRoot: string;
  /** The corpus's Go modules. When absent they are read from the `go.mod` files
   *  above the corpus's `.go` files (tests pass them directly). */
  goModules?: readonly GoModule[];
}

/** Per-computation Go resolution state: the modules and `.go` files by directory. */
interface GoResolution {
  modules: readonly GoModule[];
  filesByDir: Map<string, string[]>;
}

function buildGoResolution(options: ReachabilityOptions): GoResolution {
  const filesByDir = new Map<string, string[]>();
  for (const f of options.corpusFiles) {
    if (!f.endsWith('.go')) continue;
    const dir = path.dirname(f);
    if (!filesByDir.has(dir)) filesByDir.set(dir, []);
    filesByDir.get(dir)!.push(f);
  }
  const modules = filesByDir.size === 0
    ? []
    : options.goModules ?? readGoModules(options.projectRoot, options.corpusFiles);
  return { modules, filesByDir };
}

/** Resolve one import specifier to its internal files — a Lua `require` through
 *  Lua's module search, a Go import to every file of the package it names, and
 *  everything else via the classifier (zero or one file). */
function resolveImport(dep: string, sourceFile: string, options: ReachabilityOptions, go: GoResolution): string[] {
  if (sourceFile.endsWith('.go')) return resolveGoImport(dep, go.modules, go.filesByDir, sourceFile);
  if (sourceFile.toLowerCase().endsWith('.lua')) {
    const target = resolveLuaRequire(dep, sourceFile, options.corpusFiles, options.projectRoot);
    return target ? [target] : [];
  }
  const { classification, resolvedPath } = classifyImportSpecifier(dep, sourceFile, options.corpusFiles, {
    virtualModules: options.virtualModules,
    aliasPatterns: options.tsconfigAliases?.pathPatterns ?? [],
    pathMappings: options.tsconfigAliases?.paths ?? {},
    baseUrl: options.tsconfigAliases?.baseUrl,
    projectRoot: options.projectRoot,
  });
  if (classification === 'internal-resolved' && resolvedPath) return [resolvedPath];
  return [];
}

/**
 * The forward graph of value imports between in-repo TS/JS files. An import
 * whose every name the target exports only as a type is dropped: TypeScript
 * erases it, so it cannot take part in a runtime cycle.
 *
 * @param fileImports - The per-file import facts.
 * @param options - The corpus and alias resolution inputs.
 * @param go - Go resolution state (unused for TS/JS, passed to the shared resolver).
 * @returns Source file → its value-import targets with the importing line.
 */
function valueImportGraph(
  fileImports: readonly FileImportsFact[],
  options: ReachabilityOptions,
  go: GoResolution,
): Record<string, Array<{ target: string; line: number }>> {
  const byFile = new Map(fileImports.map((info) => [info.file, info] as const));
  const resolved = new Map<string, string[]>();
  const targetsOf = (spec: string, from: string): string[] => {
    const key = `${from}\0${spec}`;
    let t = resolved.get(key);
    if (!t) { t = resolveImport(spec, from, options, go); resolved.set(key, t); }
    return t;
  };
  // Whether `file` publishes `name` as a type only: declared or re-exported as a
  // type there, or re-exported (named or `export *`) from a file that does.
  const memo = new Map<string, boolean>();
  const isTypeName = (file: string, name: string, seen: Set<string>): boolean => {
    const key = `${file}\0${name}`;
    const known = memo.get(key);
    if (known !== undefined) return known;
    if (seen.has(key)) return false;
    seen.add(key);
    const info = byFile.get(file);
    let result = Boolean(info?.typeExports?.includes(name));
    for (const re of info?.valueImports ?? []) {
      if (result) break;
      if (!re.reexport || (re.names && !re.names.includes(name))) continue;
      result = targetsOf(re.specifier, file).some((t) => isTypeName(t, name, seen));
    }
    memo.set(key, result);
    return result;
  };
  const graph: Record<string, Array<{ target: string; line: number }>> = {};
  for (const info of fileImports) {
    if (!info.valueImports?.length) continue;
    const edges = new Map<string, number>();
    for (const imp of info.valueImports) {
      for (const target of targetsOf(imp.specifier, info.file)) {
        if (target === info.file || edges.has(target)) continue;
        if (imp.names && imp.names.length > 0 && imp.names.every((n) => isTypeName(target, n, new Set()))) continue;
        edges.set(target, imp.line);
      }
    }
    if (edges.size > 0) graph[info.file] = [...edges].map(([target, line]) => ({ target, line })).sort((a, b) => a.target.localeCompare(b.target));
  }
  return graph;
}

/** The import graph alone — the `reachability` fact minus its `scoped` flag, which
 *  is the run's declaration (set by the corpus processor), not something the graph
 *  computation can know. */
export type ReachabilityGraph = Omit<ReachabilityFact, 'scoped'>;

/**
 * Compute the reverse import adjacency from per-file imports. A file's forward
 * edges (`info.imports`) are resolved against the corpus; every resolved
 * internal target records its source as an importer. `packageEntryPoints` is
 * projected to a plain array so the fact stays serializable (§4).
 *
 * @param fileImports - The per-file import facts whose edges are reversed.
 * @param options - The corpus, alias, and entry-point resolution inputs.
 * @returns The reverse import adjacency and the package entry-point set.
 */
export function computeReachability(
  fileImports: readonly FileImportsFact[],
  options: ReachabilityOptions,
): ReachabilityGraph {
  const packageEntries = options.packageEntryPoints ?? new Set<string>();

  const go = buildGoResolution(options);
  const importersOf = new Map<string, Set<string>>();
  for (const info of fileImports) {
    for (const dep of info.imports) {
      const targets = resolveImport(dep, info.file, options, go);
      for (const t of targets) {
        if (t === info.file) continue;
        if (!importersOf.has(t)) importersOf.set(t, new Set());
        importersOf.get(t)!.add(info.file);
      }
    }
  }

  const plain: Record<string, string[]> = {};
  for (const [fp, importers] of importersOf) {
    plain[fp] = [...importers].sort();
  }
  return { importersOf: plain, packageEntryPoints: [...packageEntries], valueImportsOf: valueImportGraph(fileImports, options, go) };
}

/**
 * Derive the per-file reachability ranking the audit runner uses to order
 * findings within a severity tier. 1.0 for a framework/package entry point
 * (`isEntryPointFile` route/page/worker/script/etc. or a package.json entry),
 * 0.5 for a file imported by another, 0.0 for a file the graph references by
 * nothing (dead code). Only corpus files are scored; a file absent from the
 * corpus (a finding on something the graph never saw) is omitted so the caller
 * can fall back to a neutral 0.5 and never demote on absent data.
 *
 * The filename heuristic is the same `isEntryPointFile` the `unreferenced-module`
 * rule uses to withhold a dead-code finding: a `/scripts/` or `worker.ts` file
 * that nothing imports is a framework entry point, not dead code, and must rank
 * live (1.0) rather than dead (0.0).
 *
 * @param fileImports - The per-file import facts (the full corpus file set).
 * @param reachability - The reverse import adjacency and package entry points.
 * @returns A score per corpus file, keyed by its path.
 */
export function computeReachabilityScores(
  fileImports: readonly FileImportsFact[],
  reachability: ReachabilityGraph,
): Map<string, number> {
  const entrySet = new Set(reachability.packageEntryPoints);
  const importersOf = reachability.importersOf;

  const scores = new Map<string, number>();
  for (const info of fileImports) {
    const file = info.file;
    if (isModuleEntryPoint(info, entrySet)) scores.set(file, 1);
    else if ((importersOf[file]?.length ?? 0) > 0) scores.set(file, 0.5);
    else scores.set(file, 0);
  }
  return scores;
}

/** The reason `unreferenced-module` reports a module as `unproven` rather than dead. */
const UNPROVEN_REASON =
  'A computed specifier could not be resolved, so this module may be imported dynamically and is not provably dead code.';

/** The reason on a scoped run: the graph holds only the scoped files' imports, so a
 *  module whose importers lie outside the scope looks importer-less here. */
const PARTIAL_GRAPH_REASON =
  'No importer was found within the audited scope, but this was a scoped run and its import graph is partial — importers outside the scope were not read, so whether this module is unreferenced was not established. Run a full audit to decide.';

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

/**
 * The modules `unreferenced-module` reports `unproven` instead of dead: a module
 * with no resolved importer (and not an entry point) while the graph is known
 * to be incomplete — it was built from a scoped run's subset (`reachability.scoped`),
 * or it carries an unresolved dynamic import. Empty when the graph is whole and has
 * no computed-specifier import — then the ordinary findings are sound and this
 * disposition is not needed. This is the coverage-diagnostic half of the split; the
 * rule's `analyze` reads the same two signals to suppress the finding half.
 *
 * @param fileImports - The corpus's per-file import facts (each carries the file
 *   path, whether it has exports, and its unresolved dynamic imports).
 * @param reachability - The corpus import graph (package entry points plus the
 *   per-module resolved importer lists).
 * @returns The modules that cannot be proven dead, each carrying a file-level
 *   `unproven` disposition and the shared reason.
 */
export function computeUnprovenModules(
  fileImports: readonly FileImportsFact[],
  reachability: ReachabilityFact,
): UnprovenModule[] {
  // A scoped graph is partial (the out-of-scope importers were never read), which
  // is the stronger unsoundness, so it names the cause when both hold.
  const cause: UnprovenModule['cause'] | null = reachability.scoped
    ? 'partial-import-graph'
    : hasUnresolvedDynamicImports(fileImports)
      ? 'unresolved-dynamic-import'
      : null;
  if (cause === null) return [];
  const reason = cause === 'partial-import-graph' ? PARTIAL_GRAPH_REASON : UNPROVEN_REASON;
  const entrySet = new Set(reachability.packageEntryPoints);
  const importersOf = reachability.importersOf;

  const out: UnprovenModule[] = [];
  for (const info of fileImports) {
    if (!info.hasExports) continue;
    if (isModuleEntryPoint(info, entrySet)) continue;
    if ((importersOf[info.file]?.length ?? 0) > 0) continue;
    out.push({ file: info.file, line: 1, cause, reason });
  }
  return out;
}
