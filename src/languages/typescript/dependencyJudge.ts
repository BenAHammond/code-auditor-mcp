/**
 * Imports of packages no manifest declares — the hallucinated or forgotten
 * dependency an agent writes when it imports a package it assumes exists.
 *
 * The authorities: eslint-plugin-import `no-extraneous-dependencies` (an import
 * must be declared in package.json `dependencies`, `devDependencies`,
 * `peerDependencies` or `optionalDependencies`) and Go modules (an import path is
 * provided by the standard library, the importing module, or a `require` in its
 * go.mod). Unlike the ESLint rule, a specifier that does not resolve is still
 * judged — a package that does not exist is the case that matters most.
 *
 * Every package.json from the importing file up to the filesystem root counts,
 * so a hoisted workspace dependency declared at the repo root is declared; a
 * workspace member (named by the root's `workspaces` or pnpm-workspace.yaml, or
 * installed as a link outside `node_modules`) is declared. A file with no package.json (or go.mod) above it is not judged.
 */
import * as path from 'path';
import { readdirSync, realpathSync } from 'fs';
import { isNodeBuiltin } from './tsEcosystem.js';
import type { PackageImport } from '../../facts/imports.js';
import type { DependencyJudgement } from '../languageSupportTypes.js';
import { findInstalledPackage, nearestPackageJson } from '../../utils/installedPackage.js';
import { nearestTsconfigAliases, isTsconfigPathsAlias } from './importClassification.js';
import { readText, isAbsent } from '../readText.js';

/** The package a bare specifier names: `@scope/name` or its first segment. */
export function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** The `@types` package that types `name` (`@scope/x` → `@types/scope__x`). */
function typesPackage(name: string): string {
  return `@types/${name.startsWith('@') ? name.slice(1).replace('/', '__') : name}`;
}

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'] as const;

/** What a directory's package.json files declare, from it up to the root. */
interface Manifests {
  /** Whether any package.json was found. */
  found: boolean;
  declared: Set<string>;
}

/** TypeScript/JavaScript: the nearest package.json files (and workspaces, import maps, tsconfig aliases), caching per directory. */
export class TsDependencyJudge implements DependencyJudgement {
  private readonly byDir = new Map<string, Manifests>();

  /** Every name the package.json files from `dir` upward declare, or name themselves. */
  private manifests(dir: string): Manifests {
    const hit = this.byDir.get(dir);
    if (hit) return hit;
    const parent = path.dirname(dir);
    const above: Manifests = parent === dir ? { found: false, declared: new Set() } : this.manifests(parent);
    const text = readText(path.join(dir, 'package.json'));
    let result = above;
    const mapped = importMapKeys(dir);
    if (mapped.length > 0) result = { found: result.found, declared: new Set([...result.declared, ...mapped]) };
    if (text !== null) {
      const declared = new Set(result.declared);
      try {
        const pkg = JSON.parse(text) as Record<string, unknown>;
        if (typeof pkg.name === 'string') declared.add(pkg.name);
        for (const field of DEPENDENCY_FIELDS) {
          const group = pkg[field];
          if (group && typeof group === 'object') for (const name of Object.keys(group)) declared.add(name);
        }
        for (const member of workspaceMembers(dir, pkg.workspaces)) declared.add(member);
      } catch {
        // An unparseable package.json declares nothing more.
      }
      result = { found: true, declared };
    }
    this.byDir.set(dir, result);
    return result;
  }

  /**
   * The package an import names that its nearest package.json does not declare.
   * @param file - The importing file's absolute path.
   * @param imp - The import.
   * @param projectRoot - The audited root, for naming the manifest relative to it.
   * @returns The package and the manifest read, else null.
   */
  undeclared(file: string, imp: PackageImport, projectRoot: string): { name: string; manifest: string | null } | null {
    const name = this.undeclaredTs(file, imp);
    if (!name) return null;
    const found = nearestPackageJson(path.dirname(file));
    const rel = found ? path.relative(projectRoot, found) : null;
    return { name, manifest: found && rel !== null ? (rel.startsWith('..') ? found : rel) : 'package.json' };
  }

  /**
   * Why a TS/JS import is undeclared, or null when it is declared, exempt, or
   * cannot be judged.
   * @param file - The importing file's absolute path.
   * @param imp - The import.
   * @returns The package name when undeclared, else null.
   */
  undeclaredTs(file: string, imp: PackageImport): string | null {
    const spec = imp.specifier;
    if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('#') || spec.includes(':')) return null;
    if (isNodeBuiltin(spec)) return null;
    const dir = path.dirname(file);
    const { found, declared } = this.manifests(dir);
    if (!found) return null;
    const name = packageName(spec);
    if (declared.has(name) || (imp.typeOnly && declared.has(typesPackage(name)))) return null;
    if (!/^(@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*$/i.test(name)) return null;
    const aliases = nearestTsconfigAliases(dir);
    if (isTsconfigPathsAlias(spec, aliases)) return null;
    const configDir = nearestTsconfigDir(dir);
    if (aliases.baseUrl && configDir && readTextOrDir(path.resolve(configDir, aliases.baseUrl, name))) return null;
    if (this.isWorkspaceMember(name, dir)) return null;
    return name;
  }

  /** A workspace package: installed as a link whose real path is outside every `node_modules`. */
  private isWorkspaceMember(name: string, dir: string): boolean {
    const installed = findInstalledPackage(name, dir);
    if (!installed) return false;
    try {
      return !realpathSync(installed).split(path.sep).includes('node_modules');
    } catch {
      return false;
    }
  }
}


/**
 * The workspace patterns a root declares: package.json `workspaces` (array or
 * `{ packages }`, npm/yarn) and pnpm-workspace.yaml `packages`.
 */
function workspacePatterns(dir: string, workspaces: unknown): string[] {
  const out: string[] = [];
  const field = Array.isArray(workspaces) ? workspaces : (workspaces as { packages?: unknown } | undefined)?.packages;
  if (Array.isArray(field)) for (const p of field) if (typeof p === 'string') out.push(p);
  const yaml = readText(path.join(dir, 'pnpm-workspace.yaml'));
  // Flow style: `packages: ['apps/*', "packages/*"]`.
  const flow = /^packages\s*:\s*\[([^\]]*)\]/m.exec(yaml ?? '');
  if (flow) for (const item of flow[1].split(',')) { const p = item.trim().replace(/^['"]|['"]$/g, ''); if (p) out.push(p); }
  let inPackages = false;
  for (const raw of (yaml ?? '').split('\n')) {
    if (/^packages\s*:/.test(raw)) { inPackages = !flow; continue; }
    if (inPackages && /^\S/.test(raw)) inPackages = false;
    const item = inPackages ? /^\s*-\s*['"]?([^'"#]+?)['"]?\s*(#.*)?$/.exec(raw) : null;
    if (item) out.push(item[1]);
  }
  return out.filter((p) => !p.startsWith('!'));
}

/** How deep a `**` segment of a workspace pattern reaches. */
const WORKSPACE_GLOB_DEPTH = 4;

/**
 * The directories a workspace pattern names under `dir`, segment by segment: a name, `*` (any one
 * directory), `**` (any depth, to WORKSPACE_GLOB_DEPTH, never into node_modules or a dot directory),
 * or a segment with `*` in it (`pkg-*`).
 */
function patternDirs(dir: string, segments: readonly string[]): string[] {
  if (segments.length === 0) return [dir];
  const [head, ...rest] = segments;
  if (head === '' || head === '.') return patternDirs(dir, rest);
  if (head === '**') {
    const out: string[] = [];
    const walk = (d: string, depth: number): void => {
      out.push(...patternDirs(d, rest));
      if (depth < WORKSPACE_GLOB_DEPTH) for (const sub of subdirectories(d)) if (!/^(?:node_modules|\..*)$/.test(path.basename(sub))) walk(sub, depth + 1);
    };
    walk(dir, 0);
    return out;
  }
  if (!head.includes('*')) return patternDirs(path.join(dir, head), rest);
  const re = new RegExp(`^${head.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`);
  return subdirectories(dir).filter((d) => re.test(path.basename(d))).flatMap((d) => patternDirs(d, rest));
}

/**
 * The package names of a workspace root's members: the directories its patterns name
 * (`packages/*`, `packages/**`, `apps/*\/packages/*`) that hold a named package.json.
 */
function workspaceMembers(dir: string, workspaces: unknown): string[] {
  const names: string[] = [];
  for (const pattern of workspacePatterns(dir, workspaces)) {
    for (const d of new Set(patternDirs(dir, pattern.split('/')))) {
      const text = readText(path.join(d, 'package.json'));
      try {
        const name = text === null ? undefined : (JSON.parse(text) as { name?: unknown }).name;
        if (typeof name === 'string') names.push(name);
      } catch {
        // an unparseable member names nothing
      }
    }
  }
  return names;
}

const workspaceNamesByDir = new Map<string, ReadonlySet<string>>();

/**
 * The package names of every workspace a directory sits in: the members each package.json
 * (`workspaces`) or pnpm-workspace.yaml from `dir` upward declares. Cached per directory.
 * @param dir - The directory to start from (absolute).
 * @returns The workspace members' package names.
 */
function workspaceNamesAbove(dir: string): ReadonlySet<string> {
  const hit = workspaceNamesByDir.get(dir);
  if (hit) return hit;
  const parent = path.dirname(dir);
  const names = new Set(parent === dir ? [] : workspaceNamesAbove(parent));
  const text = readText(path.join(dir, 'package.json'));
  let workspaces: unknown;
  try {
    workspaces = text === null ? undefined : (JSON.parse(text) as { workspaces?: unknown }).workspaces;
  } catch {
    workspaces = undefined;
  }
  for (const member of workspaceMembers(dir, workspaces)) names.add(member);
  workspaceNamesByDir.set(dir, names);
  return names;
}

/**
 * Whether a bare specifier names a package of the importing file's own workspace (a monorepo
 * member: `@acme/pricing` beside `packages/app`), so project code though shaped like a package.
 * @param specifier - The import specifier.
 * @param importer - The importing file (absolute).
 * @returns Whether the specifier's package is a workspace member.
 */
export function isWorkspacePackage(specifier: string, importer: string): boolean {
  if (specifier.startsWith('.') || specifier.startsWith('/')) return false;
  return workspaceNamesAbove(path.dirname(importer)).has(packageName(specifier));
}

/** The immediate subdirectories of `dir`. */
function subdirectories(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
  } catch (err) {
    if (isAbsent(err)) return [];
    throw err;
  }
}

/**
 * The bare specifiers an import map in `dir` declares: the `imports` keys of
 * any `*importmap*.json` (WICG import maps, read by Deno and Bun) and of
 * `deno.json` / `deno.jsonc`. A key ending in `/` maps a prefix; its package
 * name is what it declares.
 */
function importMapKeys(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir).filter((f) => /importmap.*\.json$/i.test(f) || f === 'deno.json' || f === 'deno.jsonc');
  } catch (err) {
    if (isAbsent(err)) return [];
    throw err;
  }
  const keys: string[] = [];
  for (const f of entries) {
    try {
      const map = JSON.parse((readText(path.join(dir, f)) ?? '').replace(/^\s*\/\/.*$/gm, '')) as { imports?: Record<string, unknown> };
      for (const key of Object.keys(map.imports ?? {})) keys.push(packageName(key.replace(/\/$/, '')));
    } catch {
      // an unparseable map declares nothing
    }
  }
  return keys;
}

/** The directory of the nearest tsconfig.json at or above `dir`, or null. */
function nearestTsconfigDir(dir: string): string | null {
  for (let d = dir; ; d = path.dirname(d)) {
    if (readText(path.join(d, 'tsconfig.json')) !== null) return d;
    if (path.dirname(d) === d) return null;
  }
}

/** Whether `p` exists as a file or a directory, probing TS/JS extensions. */
function readTextOrDir(p: string): boolean {
  for (const candidate of [p, `${p}.ts`, `${p}.tsx`, `${p}.js`, `${p}.jsx`, path.join(p, 'index.ts'), path.join(p, 'index.js')]) {
    try {
      realpathSync(candidate);
      return true;
    } catch {
      // try the next form
    }
  }
  return false;
}
