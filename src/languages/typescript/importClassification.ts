/**
 * Spec 60.1 — import specifier classification at emission (five classes).
 *
 * Supersedes Spec 60's three-class scheme. Every import specifier is exactly one of
 * five classes:
 *
 *   - `package`           — does not begin with `.` or `/`, does not match a tsconfig
 *                           `paths` pattern, and does not begin with `@/`. A complete
 *                           answer (Node builtin, npm package, scoped package); never
 *                           an edge.
 *   - `unresolved-alias`  — does not begin with `.` or `/`, and *does* match a tsconfig
 *                           `paths` pattern or begins with `@/`, but its target did not
 *                           resolve to a corpus file. A gap in the tool's coverage of the
 *                           project, not a defect in the project (never an edge).
 *   - `internal-resolved` — begins with `.` or `/`, and normalization finds exactly one
 *                           existing file in the corpus file set. Carries that path.
 *   - `internal-broken`   — begins with `.` or `/`, and normalization finds no existing
 *                           file. A real defect in the audited project.
 *   - `unresolved-virtual` — begins with `.` or `/`, and the specifier exactly matches a
 *                           configured virtual-module entry (e.g. Blitz's `.blitz`).
 *
 * This deliberately does NOT use `resolveDependency` (src/graph/importGraph.ts) — that
 * function's basename / path-segment fallback produced blitz tested=350 against a truth
 * of 39, and is exactly what this spec exists to replace. It reuses only `normalizePath`,
 * which the spec forbids reimplementing.
 */

import { nearestPackageJson } from '../../utils/installedPackage.js';
import fs from 'node:fs';
import path from 'path';
import { normalizePath } from '../../graph/importGraph.js';
import { isPackageSpecifier } from './moduleSpecifier.js';
import { stripJsonc } from '../../utils/jsonc.js';

export type { SpecifierClassification, ClassifiedSpecifier } from '../languageSupportTypes.js';
import type { ClassifiedSpecifier } from '../languageSupportTypes.js';
import { escapeRegExp } from '../../core/regex.js';

/** Options threaded in by the caller (pure-function inputs — no I/O here). */
export interface ClassifyOptions {
  /** Virtual-module specifiers matched exactly. Defaults to DEFAULT_VIRTUAL_MODULES. */
  virtualModules?: readonly string[];
  /** tsconfig `compilerOptions.paths` keys, used for pattern matching only. */
  aliasPatterns?: readonly string[];
  /** Full tsconfig `compilerOptions.paths` mapping (pattern → targets), used to
   *  resolve alias specifiers to files. */
  pathMappings?: Readonly<Record<string, readonly string[]>>;
  /** tsconfig `compilerOptions.baseUrl`, resolved against `projectRoot` when
   *  relative. Only meaningful alongside `pathMappings`. */
  baseUrl?: string;
  /** Absolute project root — the base `baseUrl` resolves against. */
  projectRoot?: string;
}

/**
 * Extensions stripped off the base path before probing — ESM TypeScript writes
 * `./types.js` for a file named `types.ts`, so exact resolution of the `.js` form
 * fails until the extension is removed.
 */
const JS_STRIP_EXTS = ['.js', '.jsx', '.mjs', '.cjs'] as const;

/**
 * Extensions probed in order. Declaration extensions are appended LAST so a `.ts`
 * beats a `.d.ts` at the same stem. `.d.ts` was missing from Spec 60's list, which
 * classified knex's `../types` (resolving to a `.d.ts`) as broken.
 */
const PROBE_EXTS = [
  '.ts', '.tsx', '.mts', '.cts',
  '.js', '.jsx', '.mjs', '.cjs',
  '.d.ts', '.d.mts', '.d.cts',
] as const;

/** Default virtual-module list. A project overrides via config (not code). */
export const DEFAULT_VIRTUAL_MODULES: readonly string[] = ['.blitz'];

/**
 * Strip a trailing `?query` and `#fragment` suffix. Done first, before the alias
 * check, the virtual check, and the `.js`→`.ts` strip — so `./x.jsonl?raw`
 * normalizes as `./x.jsonl` (Vite convention) and `./x.js#frag` still strips `.js`.
 */
function stripQueryAndFragment(specifier: string): string {
  const q = specifier.indexOf('?');
  const h = specifier.indexOf('#');
  let end = specifier.length;
  if (q >= 0) end = Math.min(end, q);
  if (h >= 0) end = Math.min(end, h);
  return specifier.slice(0, end);
}

/**
 * Match a tsconfig `paths` key pattern against a specifier. `*` matches any string
 * (including empty), matching tsconfig's documented semantics. Pattern matching only
 * — this never resolves the alias to a file.
 */
function matchesPathsPattern(specifier: string, pattern: string): boolean {
  const re = new RegExp('^' + pattern.split('*').map(escapeRegExp).join('.*') + '$');
  return re.test(specifier);
}

/**
 * Probe a resolved base path for an existing corpus file: exact, then JS
 * extension stripped + TypeScript probe extensions, then `/index` forms.
 * Returns the first existing file, or `undefined`.
 */
function probeResolvedPath(base: string, corpusFiles: ReadonlySet<string>): string | undefined {
  return probeCandidates(base).find((candidate) => corpusFiles.has(candidate));
}

/** The paths a resolved import base is probed at, in order: the base itself,
 *  its extension stripped + each probe extension, then the `/index` forms. */
function probeCandidates(base: string): string[] {
  let stripped = base;
  for (const ext of JS_STRIP_EXTS) {
    if (base.endsWith(ext)) {
      stripped = base.slice(0, base.length - ext.length);
      break;
    }
  }
  const candidates: string[] = [base];
  for (const ext of PROBE_EXTS) candidates.push(stripped + ext);
  for (const ext of PROBE_EXTS) candidates.push(stripped + '/index' + ext);
  return candidates;
}

/**
 * The paths a relative import could resolve to, exactly as
 * {@link classifyImportSpecifier} probes them. Empty for a bare specifier.
 * @param specifier The import specifier (`./util.js`).
 * @param sourceFile The importing file.
 * @returns The candidate paths, in probe order.
 */
export function relativeImportCandidates(specifier: string, sourceFile: string): string[] {
  const clean = stripQueryAndFragment(specifier);
  if (!clean.startsWith('.')) return [];
  return probeCandidates(normalizePath(path.join(path.dirname(sourceFile), clean)));
}

/** A relative specifier in an import, export-from, `require` or dynamic `import()`. */
const RELATIVE_SPECIFIER = /(?:\bfrom|\bimport|\brequire\s*\(|\bimport\s*\()\s*['"](\.[^'"\n]*)['"]/g;

/**
 * The relative specifiers a script file's text imports. A match in a comment
 * only adds a path to check, never a wrong resolution.
 * @param text The file's text.
 * @returns The distinct relative specifiers.
 */
export function relativeSpecifiers(text: string): string[] {
  return [...new Set([...text.matchAll(RELATIVE_SPECIFIER)].map((m) => m[1]))];
}

/**
 * Resolve a bare specifier through tsconfig `paths` mappings (alias resolution).
 *
 * For each mapping whose pattern matches the specifier, the `*` wildcard is
 * captured and substituted into each target pattern; the result is resolved
 * against `baseUrl` (relative to `projectRoot`) and probed against the corpus.
 * Returns the first existing file, or `undefined` when nothing resolves.
 *
 * tsconfig `paths` supports a single `*` per pattern; multiple stars are
 * unsupported here (they have no defined substitution order anyway).
 */
function resolveAliasTarget(
  specifier: string,
  options: ClassifyOptions,
  corpusFiles: ReadonlySet<string>,
): string | undefined {
  const mappings = options.pathMappings;
  const root = options.projectRoot;
  if (!mappings || !root) return undefined;

  for (const [pattern, targets] of Object.entries(mappings)) {
    let wildcard: string | null = null;
    const starIdx = pattern.indexOf('*');
    if (starIdx !== -1) {
      const prefix = pattern.slice(0, starIdx);
      const suffix = pattern.slice(starIdx + 1);
      if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
      wildcard = specifier.slice(prefix.length, specifier.length - suffix.length);
    } else if (specifier !== pattern) {
      continue;
    }

    for (const target of targets) {
      const substituted = wildcard === null ? target : target.split('*').join(wildcard);
      const base = normalizePath(path.resolve(root, options.baseUrl ?? '.', substituted));
      const resolved = probeResolvedPath(base, corpusFiles);
      if (resolved) return resolved;
    }
  }
  return undefined;
}

/**
 * Classify a single import specifier against the corpus file set.
 *
 * @param specifier   The raw specifier as written (quotes stripped), e.g. `react`,
 *                    `./types.js`, `@/components/Button`, `.blitz`, `./x.jsonl?raw`.
 * @param sourceFile  The absolute path of the file the specifier is written in.
 * @param corpusFiles The in-memory set of absolute paths in the corpus (the stage-1
 *                    discovery file list). Existence is checked against this set —
 *                    never `fs.existsSync`.
 * @param options     `virtualModules` (exact-match virtual list), `aliasPatterns`
 *                    (tsconfig `paths` keys), `pathMappings` (full `paths` mapping),
 *                    and `baseUrl`/`projectRoot` (for alias + baseUrl-rooted bare
 *                    resolution). All default to empty; the caller supplies them
 *                    from config/tsconfig.
 * @returns The five-way classification plus the resolved path when internal.
 */
export function classifyImportSpecifier(
  specifier: string,
  sourceFile: string,
  corpusFiles: ReadonlySet<string>,
  options: ClassifyOptions = {},
): ClassifiedSpecifier {
  const clean = stripQueryAndFragment(specifier);

  // 1. Bare (non-relative) specifier → alias resolution, then package vs alias.
  if (!clean.startsWith('.') && !clean.startsWith('/')) {
    options = governingOptions(sourceFile, options);
    // A tsconfig `paths` alias that resolves to a corpus file is a live internal
    // edge, not a coverage gap — resolve it before falling back to classification.
    const aliasTarget = resolveAliasTarget(clean, options, corpusFiles);
    if (aliasTarget) return { classification: 'internal-resolved', resolvedPath: aliasTarget };

    // A `baseUrl`-rooted bare import (classic node resolution with `baseUrl`):
    // `baseUrl + specifier` resolves a local file — e.g. hhra's `from "app/actions"`
    // with `baseUrl: "."`. Probe it before declaring `package`; a non-existent
    // target (e.g. `react`) simply misses and falls through to `package`.
    if (options.baseUrl && options.projectRoot) {
      const baseUrlTarget = probeResolvedPath(
        normalizePath(path.resolve(options.projectRoot, options.baseUrl, clean)),
        corpusFiles,
      );
      if (baseUrlTarget) return { classification: 'internal-resolved', resolvedPath: baseUrlTarget };
    }

    if (!isPackageSpecifier(clean)) return { classification: 'unresolved-alias' };
    for (const pattern of options.aliasPatterns ?? []) {
      if (matchesPathsPattern(clean, pattern)) {
        return { classification: 'unresolved-alias' };
      }
    }
    return { classification: 'package' };
  }

  // 2. Relative/absolute specifier that exactly matches a virtual-module entry.
  //    Defaults to DEFAULT_VIRTUAL_MODULES (['.blitz']); the caller overrides it
  //    from config.
  if ((options.virtualModules ?? DEFAULT_VIRTUAL_MODULES).includes(clean)) {
    return { classification: 'unresolved-virtual' };
  }

  // 3. base = normalize(join(dirname(sourceFile), clean)). `path.join` resolves
  //    `.`/`..`; `normalizePath` converts backslashes and preserves a leading slash.
  const base = normalizePath(path.join(path.dirname(sourceFile), clean));

  // 4-5. Probe in order — first existing file in the corpus file set wins.
  const resolved = probeResolvedPath(base, corpusFiles);
  if (resolved) return { classification: 'internal-resolved', resolvedPath: resolved };

  return { classification: 'internal-broken' };
}

/**
 * The options a file's bare specifiers resolve under. A file governed by a
 * nested tsconfig.json (a monorepo app's `apps/web/tsconfig.json`) resolves
 * against that config's `paths`/`baseUrl`, as tsc does for a file it is given;
 * a file governed by the root config (or none below it) keeps the caller's.
 *
 * @param sourceFile - The importing file.
 * @param options - The caller's options, built from the project-root tsconfig.
 * @returns Options whose alias fields come from the governing tsconfig.
 */
function governingOptions(sourceFile: string, options: ClassifyOptions): ClassifyOptions {
  if (!options.projectRoot) return options;
  const root = path.resolve(options.projectRoot);
  const governing = governingTsconfig(path.dirname(path.resolve(sourceFile)), root);
  if (!governing || governing.configDir === root) return options;
  const { aliases } = governing;
  const base = aliases.pathsBase ?? governing.configDir;
  return {
    ...options,
    aliasPatterns: aliases.pathPatterns,
    pathMappings: aliases.paths,
    baseUrl: aliases.baseUrl !== undefined ? '.' : undefined,
    projectRoot: base,
  };
}

/**
 * The `paths` of the tsconfig.json governing a file, with the directory its
 * targets resolve from: the nearest config at or above the file, no higher than
 * the project root, as tsc finds it.
 *
 * @param sourceFile - The importing file.
 * @param projectRoot - The audited project's root.
 * @returns The mapping and its base directory, or null when no config governs the file.
 */
export function governingTsconfigPaths(
  sourceFile: string,
  projectRoot: string,
): { paths: Readonly<Record<string, readonly string[]>>; base: string } | null {
  const governing = governingTsconfig(path.dirname(path.resolve(sourceFile)), path.resolve(projectRoot));
  if (!governing) return null;
  return { paths: governing.aliases.paths, base: governing.aliases.pathsBase ?? governing.configDir };
}

/** The nearest tsconfig.json at or above a directory, no higher than the
 *  project root; cached by directory and re-read when the config's mtime changes. */
const governingTsconfigCache = new Map<string, { configDir: string; mtimeMs: number; aliases: TsconfigAliases } | null>();

function governingTsconfig(fromDir: string, root: string): { configDir: string; aliases: TsconfigAliases } | null {
  if (fromDir !== root && !fromDir.startsWith(root + path.sep)) return null;
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'tsconfig.json');
    let mtimeMs: number | null = null;
    try { mtimeMs = fs.statSync(candidate).mtimeMs; } catch { /* no config here */ }
    if (mtimeMs !== null) {
      const cached = governingTsconfigCache.get(candidate);
      if (cached && cached.mtimeMs === mtimeMs) return cached;
      const entry = { configDir: dir, mtimeMs, aliases: readTsconfigAliases(dir) };
      governingTsconfigCache.set(candidate, entry);
      return entry;
    }
    if (dir === root || path.dirname(dir) === dir) return null;
  }
}

// ── tsconfig alias reading ──────────────────────────────────────────────────

/**
 * The import-alias settings read from a project's tsconfig.json (`paths`,
 * `baseUrl`). Import classification uses them to resolve alias specifiers to
 * project files.
 */
export interface TsconfigAliases {
  /** Keys of `compilerOptions.paths` (e.g. `['@/*', '~/*']`). */
  pathPatterns: string[];
  /** Raw `compilerOptions.baseUrl` string, if present. */
  baseUrl?: string;
  /** Whether a readable, parseable tsconfig.json existed at projectRoot. */
  hasTsconfig: boolean;
  /** Full `compilerOptions.paths` mapping: pattern → target patterns. */
  paths: Record<string, string[]>;
  /** Absolute directory `paths` targets resolve from, as tsc resolves them:
   *  `baseUrl` against the config that declares it, else the directory of the
   *  config that declares `paths`. */
  pathsBase?: string;
}

/**
 * Read `compilerOptions.paths` + `baseUrl` from the project's tsconfig.json for
 * alias classification and resolution. Behavior:
 *   - absent — returns `{ hasTsconfig: false, pathPatterns: [] }` (a project with no
 *     tsconfig still classifies `@/`-prefixed specifiers as alias, independent of this).
 *   - malformed (JSON parse fails, or comments the stripper can't recover from) —
 *     same as absent.
 *   - `extends` — the extended config is read first (relative to the extending file),
 *     then this config's `paths`/`baseUrl` override it. A cycle or a non-relative
 *     (package-name) extends that can't be read yields the base as empty.
 */
export function readTsconfigAliases(projectRoot: string): TsconfigAliases {
  const visited = new Set<string>();
  return readTsconfigAt(path.resolve(projectRoot, 'tsconfig.json'), visited);
}

/** The nearest tsconfig.json at or above a directory, cached by directory and
 *  re-read when the file's mtime changes (the daemon outlives edits). */
const nearestTsconfigCache = new Map<string, { configPath: string | null; mtimeMs: number; aliases: TsconfigAliases }>();

const NO_TSCONFIG: TsconfigAliases = { pathPatterns: [], hasTsconfig: false, paths: {} };

/**
 * The `paths`/`baseUrl` of the tsconfig.json that governs a file: the nearest
 * one at or above its directory, as tsc finds it for a file it is given. For a
 * caller that judges one file at a time and holds no project root.
 *
 * @param fromDir - The directory of the file being judged.
 * @returns That tsconfig's aliases, or empty aliases when there is none.
 */
export function nearestTsconfigAliases(fromDir: string): TsconfigAliases {
  let configPath: string | null = null;
  for (let dir = path.resolve(fromDir); ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, 'tsconfig.json');
    if (fs.existsSync(candidate)) { configPath = candidate; break; }
    if (path.dirname(dir) === dir) break;
  }
  if (!configPath) return NO_TSCONFIG;
  const mtimeMs = fs.statSync(configPath).mtimeMs;
  const cached = nearestTsconfigCache.get(configPath);
  if (cached && cached.mtimeMs === mtimeMs) return cached.aliases;
  const aliases = readTsconfigAliases(path.dirname(configPath));
  nearestTsconfigCache.set(configPath, { configPath, mtimeMs, aliases });
  return aliases;
}

/**
 * True when a specifier names the project's own code by a tsconfig `paths`
 * alias (`components/*` → `src/components/*`), which a package-name shape check
 * cannot tell apart from an installed package.
 *
 * @param specifier - The module specifier as written.
 * @param aliases - The governing tsconfig's aliases.
 * A catch-all `"*"` matches every bare specifier, and tsc falls back to
 * node_modules when its targets hold no file, so under it a specifier is
 * project code only when a target resolves to a file on disk (`utils` →
 * `src/utils.ts`), not a package (`react`).
 *
 * @returns Whether a `paths` pattern maps the specifier to project code.
 */
export function isTsconfigPathsAlias(specifier: string, aliases: TsconfigAliases): boolean {
  return aliases.pathPatterns.some((pattern) => (pattern === '*'
    ? catchAllResolves(specifier, aliases)
    : matchesPathsPattern(specifier, pattern)));
}

/** catchAllResolves answers by paths base and specifier, kept briefly: one
 *  audit asks the same question per file, while a long-lived daemon must see
 *  a module created or deleted between audits. */
const catchAllCache = new Map<string, { found: boolean; at: number }>();
const CATCH_ALL_TTL_MS = 5_000;

/**
 * Whether a `"*"` target outside node_modules holds the specifier as a file on
 * disk. A `node_modules/*` target (an old way to type packages) maps packages
 * to themselves: they stay packages.
 */
function catchAllResolves(specifier: string, aliases: TsconfigAliases): boolean {
  if (!aliases.pathsBase) return false;
  const targets = aliases.paths['*'] ?? [];
  const key = `${aliases.pathsBase}\0${targets.join('|')}\0${specifier}`;
  const now = Date.now();
  const cached = catchAllCache.get(key);
  if (cached && now - cached.at < CATCH_ALL_TTL_MS) return cached.found;
  if (catchAllCache.size > 10_000) for (const [k, v] of catchAllCache) if (now - v.at >= CATCH_ALL_TTL_MS) catchAllCache.delete(k);
  const found = targets.filter((target) => !/(^|[\\/])node_modules([\\/]|$)/.test(target)).some((target) =>
    probeCandidates(path.resolve(aliases.pathsBase as string, target.replace('*', specifier)))
      .some((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()));
  catchAllCache.set(key, { found, at: now });
  return found;
}

function readTsconfigAt(configPath: string, visited: Set<string>): TsconfigAliases {
  if (visited.has(configPath)) return { pathPatterns: [], hasTsconfig: false, paths: {} };
  visited.add(configPath);

  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf-8');
  } catch {
    return { pathPatterns: [], hasTsconfig: false, paths: {} };
  }

  let parsed: { extends?: unknown; compilerOptions?: { baseUrl?: unknown; paths?: unknown } };
  try {
    parsed = (JSON.parse(stripJsonc(raw)) ?? {}) as typeof parsed;
  } catch {
    return { pathPatterns: [], hasTsconfig: false, paths: {} };
  }

  let base: TsconfigAliases = { pathPatterns: [], hasTsconfig: false, paths: {} };
  if (typeof parsed.extends === 'string') {
    base = readTsconfigAt(path.resolve(path.dirname(configPath), parsed.extends), visited);
  }

  const co = parsed.compilerOptions ?? {};
  const baseUrl: string | undefined =
    typeof co.baseUrl === 'string' ? co.baseUrl : base.baseUrl;
  const paths: Record<string, string[]> =
    co.paths && typeof co.paths === 'object' && !Array.isArray(co.paths)
      ? (co.paths as Record<string, string[]>)
      : base.paths;
  const pathPatterns: string[] = Object.keys(paths);
  const pathsBase =
    typeof co.baseUrl === 'string' ? path.resolve(path.dirname(configPath), co.baseUrl)
      : co.paths && typeof co.paths === 'object' && !Array.isArray(co.paths) ? path.dirname(configPath)
        : base.pathsBase;

  return { pathPatterns, baseUrl, paths, pathsBase, hasTsconfig: true };
}

// ── package.json entry-point reading ─────────────────────────────────────────

/**
 * The entry points a project's package.json declares, as absolute paths plus
 * their sibling facade files. Used so published entry files are not reported
 * as unreferenced modules.
 */
export interface PackageEntryPoints {
  /** Absolute paths of declared entry points plus their sibling facades. */
  entryPaths: string[];
  /** Whether a readable, parseable package.json existed at projectRoot. */
  hasPackageJson: boolean;
}

/**
 * Facade extensions in stem-stripping order. Declaration extensions (`.d.mts`,
 * `.d.cts`, `.d.ts`) come first so `knex.d.mts` strips its stem to `knex`
 * rather than `knex.d`; the code extensions follow. This is the module-format
 * set a published package ships its entry in — and the `.mjs` / `.d.mts` /
 * `.cjs` siblings of `main` are exactly the files `unreferenced-module` flags
 * dead (knex's `knex.mjs` / `knex.d.mts` beside `main: knex.js`), because no
 * in-tree import ever reaches them.
 */
const FACADE_EXTS = [
  '.d.mts', '.d.cts', '.d.ts',
  '.mts', '.cts', '.tsx',
  '.mjs', '.cjs', '.jsx', '.js', '.ts',
] as const;

function stripFacadeExt(p: string): string {
  for (const ext of FACADE_EXTS) {
    if (p.endsWith(ext)) return p.slice(0, p.length - ext.length);
  }
  return p;
}

/**
 * Collect relative subpath targets (`./dist/x.js`) from an `exports` field.
 * `exports` is a nested structure of condition keys (`import`, `require`,
 * `node`, `types`, `default`, …) over string targets, fallback arrays, or
 * nested objects. Only string leaves are local files; a non-relative leaf
 * (a package name or bare pattern) is not.
 */
function collectExportsTargets(exports: unknown, out: string[]): void {
  if (typeof exports === 'string') {
    if (exports.startsWith('./')) out.push(exports);
    return;
  }
  if (Array.isArray(exports)) {
    for (const e of exports) collectExportsTargets(e, out);
    return;
  }
  if (exports && typeof exports === 'object') {
    for (const v of Object.values(exports as Record<string, unknown>)) {
      collectExportsTargets(v, out);
    }
  }
}

/**
 * Pure: expand declared entry paths (package.json `main`/`module`/`types`/
 * `bin`/`exports` targets) into their absolute paths plus every sibling facade.
 * `main: knex.js` expands to `knex.js`, `knex.mjs`, `knex.cjs`, `knex.d.mts`,
 * … so the ESM/types facades that no in-tree import reaches are still counted
 * as live. Each declared path is resolved against `projectRoot`; `./`-prefixed
 * and extensionless entries resolve the same way.
 *
 * @param declared - Declared entry-point paths from the package manifest.
 * @param projectRoot - Absolute project root to resolve entry paths against.
 * @returns Set of absolute entry paths plus their sibling facades.
 */
function expandEntryPointFacades(
  declared: readonly string[],
  projectRoot: string,
): Set<string> {
  const entryPaths = new Set<string>();
  for (const d of declared) {
    const resolved = normalizePath(path.resolve(projectRoot, d));
    entryPaths.add(resolved);
    const stem = stripFacadeExt(resolved);
    for (const ext of FACADE_EXTS) entryPaths.add(stem + ext);
  }
  return entryPaths;
}

/**
 * Read a package's declared entry points from package.json and expand each into
 * its sibling facades. A file reachable only through the package manifest is an
 * entry point, not dead code — the filename heuristic (`clIsEntryPointFile`)
 * covers `app`/`route`/`page`/`index` but not `knex.mjs` / `knex.d.mts`, so a
 * published library's facades were being flagged `unreferenced-module`.
 *
 * Malformed or absent package.json yields an empty set (same failure mode as
 * `readTsconfigAliases`).
 *
 * @param projectRoot - Absolute project root whose package.json is read.
 * @returns Declared entry points expanded to facades, plus whether package.json existed.
 */
export function readPackageEntryPoints(projectRoot: string): PackageEntryPoints {
  let raw: string;
  try {
    raw = fs.readFileSync(path.resolve(projectRoot, 'package.json'), 'utf-8');
  } catch {
    return { entryPaths: [], hasPackageJson: false };
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = (JSON.parse(stripJsonc(raw)) ?? {}) as Record<string, unknown>;
  } catch {
    return { entryPaths: [], hasPackageJson: false };
  }

  const declared: string[] = [];
  for (const key of ['main', 'module', 'types', 'typings']) {
    const v = parsed[key];
    if (typeof v === 'string') declared.push(v);
  }
  const bin = parsed.bin;
  if (typeof bin === 'string') declared.push(bin);
  else if (bin && typeof bin === 'object' && !Array.isArray(bin)) {
    for (const v of Object.values(bin as Record<string, unknown>)) {
      if (typeof v === 'string') declared.push(v);
    }
  }
  collectExportsTargets(parsed.exports, declared);

  return { entryPaths: [...expandEntryPointFacades(declared, projectRoot)], hasPackageJson: true };
}

// ── files package.json scripts run by path ───────────────────────────────────

/** A source file a script command can name: a JS/TS module path. */
const SCRIPT_FILE = /^[\w@.\/-]+\.(?:[cm]?[jt]sx?)$/;

/** Programs whose next file argument is the module they execute. */
const RUNNERS = new Set(['node', 'tsx', 'ts-node', 'ts-node-esm', 'bun', 'deno', 'vite-node', 'esno', 'esr', 'babel-node', 'jiti', 'sucrase-node']);

/** Options whose value is a file the tool loads (`--config playwright.config.ts`). */
const CONFIG_OPTIONS = new Set(['--config', '-c']);

/** The token as a path: quotes stripped, `--opt=value` read as its value. */
function tokenValue(token: string): string {
  return token.replace(/^--?[\w-]+=/, '').replace(/^['"]|['"]$/g, '');
}

/** The file one command runs or loads, if it names one by path. */
function commandFiles(tokens: readonly string[]): string[] {
  const out: string[] = [];
  const isFile = (t: string): boolean => SCRIPT_FILE.test(tokenValue(t)) && !t.includes('*');
  // A command that is itself a path (`./scripts/build.mjs`) executes it.
  if (tokens[0] && isFile(tokens[0])) out.push(tokenValue(tokens[0]));
  let runnerSeen = false;
  tokens.forEach((t, i) => {
    const flag = t.split('=')[0];
    if (CONFIG_OPTIONS.has(flag)) {
      const value = t.includes('=') ? t : tokens[i + 1];
      if (value && isFile(value)) out.push(tokenValue(value));
      return;
    }
    if (RUNNERS.has(t)) { runnerSeen = true; return; }
    // The runner's first file argument is the module it runs; later ones are its own arguments.
    if (runnerSeen && !t.startsWith('-') && isFile(t)) { out.push(tokenValue(t)); runnerSeen = false; }
  });
  return out;
}

/**
 * The files a package's scripts run or load by path: the file a runner
 * executes (`node tools/gen.mjs`, `pnpm exec tsx src/ops/sync.ts`), a config a
 * tool loads (`playwright test --config playwright.config.deploy.ts`), or a
 * script executed directly. Each is an entry point however little imports it.
 * A file a command only reads as input (`eslint deprecations.js`, `prettier
 * --write x.ts`) is not run, so it is not one. A command is split on `&&`,
 * `||`, `;` and `|`, then on spaces.
 *
 * @param manifestDir - Absolute directory holding the package.json.
 * @param scripts - The manifest's `scripts` object.
 * @returns Absolute paths of the files the commands run or load, resolved against the manifest's directory.
 */
export function scriptEntryFiles(manifestDir: string, scripts: unknown): string[] {
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return [];
  const out = new Set<string>();
  for (const command of Object.values(scripts as Record<string, unknown>)) {
    if (typeof command !== 'string') continue;
    for (const part of command.split(/&&|\|\||;|\|/)) {
      for (const file of commandFiles(part.trim().split(/\s+/))) out.add(normalizePath(path.resolve(manifestDir, file)));
    }
  }
  return [...out];
}

/**
 * The corpus files some package.json's scripts run by path. Every package.json
 * at or above a JS/TS corpus file (up to the project root) is read, so a
 * nested app's own manifest counts. Only files in the corpus are returned.
 *
 * @param projectRoot - Absolute project root (the highest directory read).
 * @param corpusFiles - The run's files, absolute.
 * @returns Corpus files a script names.
 */
export function readScriptEntryPoints(projectRoot: string, corpusFiles: readonly string[]): string[] {
  const root = path.resolve(projectRoot);
  const corpus = new Set(corpusFiles.map((f) => normalizePath(f)));
  const dirs = new Set<string>();
  for (const f of corpusFiles) {
    if (!/\.[cm]?[jt]sx?$/.test(f)) continue;
    for (let dir = path.dirname(f); dir.startsWith(root) && !dirs.has(dir); dir = path.dirname(dir)) {
      dirs.add(dir);
      if (dir === root) break;
    }
  }
  const found = new Set<string>();
  for (const dir of dirs) {
    let scripts: unknown;
    try {
      scripts = JSON.parse(stripJsonc(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'))).scripts;
    } catch {
      continue; // no package.json here, or not JSON
    }
    for (const file of scriptEntryFiles(dir, scripts)) if (corpus.has(file)) found.add(file);
  }
  return [...found];
}

// ── declared type packages (ambient-type gate) ───────────────────────────────

/**
 * The project's *declared type packages* — the packages whose ambient type names
 * the project has opted into, read from its own statements: package.json
 * `dependencies` ∪ `devDependencies` ∪ tsconfig `compilerOptions.types`. The
 * receiver-resolution ambient arm (Spec 70 criterion 9, Item 3) credits an
 * unbound DB-handle type name (`D1Database` with no import) only when its
 * declaring package is declared here; otherwise the name resolved to nothing.
 *
 * Both files are already read for the alias/entry-point work
 * (`readTsconfigAliases` / `readPackageEntryPoints`); this reads the one field
 * each of those drops (`types` / dependency keys). Absent or malformed files
 * contribute nothing (the gate's safe default: no declared dependency, no
 * ambient credit). tsconfig `extends` is not followed for `types` — a base
 * config's `types` is uncommon, and missing it abstains (`unproven`) rather than
 * over-crediting.
 *
 * @param projectRoot - Absolute project root whose package.json + tsconfig.json are read.
 * @returns The union of declared dependency and type-package names.
 */
export function readDeclaredTypePackages(projectRoot: string): ReadonlySet<string> {
  const declared = new Set<string>();

  try {
    // Node's package scope: the nearest package.json at or above the root, so
    // an audit of `src/` reads the project's declarations one level up.
    const pkgPath = nearestPackageJson(projectRoot);
    if (pkgPath === null) throw new Error('no package.json in scope');
    const pkg = JSON.parse(stripJsonc(fs.readFileSync(pkgPath, 'utf-8')));
    for (const key of ['dependencies', 'devDependencies'] as const) {
      const obj = pkg[key];
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const name of Object.keys(obj as Record<string, unknown>)) declared.add(name);
      }
    }
  } catch {
    // absent/malformed package.json — no declared runtime deps.
  }

  try {
    const ts = JSON.parse(stripJsonc(fs.readFileSync(path.resolve(projectRoot, 'tsconfig.json'), 'utf-8')));
    const types = ts?.compilerOptions?.types;
    if (Array.isArray(types)) {
      for (const t of types) if (typeof t === 'string') declared.add(t);
    }
  } catch {
    // absent/malformed tsconfig — no declared type packages.
  }

  return declared;
}
