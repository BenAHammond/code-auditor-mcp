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
import { readFileSync, readdirSync, realpathSync } from 'fs';
import type { ASTNode } from '../languages/types.js';
import { isNodeBuiltin } from '../languages/provenance/tsEcosystem.js';
import { findInstalledPackage, nearestPackageJson } from '../utils/installedPackage.js';
import { nearestTsconfigAliases, isTsconfigPathsAlias } from '../graph/importClassification.js';
import { parseGoModulePath, parseGoRequires } from '../languages/go/goModules.js';
import { GO_STDLIB_PACKAGES } from '../languages/go/goResolution.js';

/** One module specifier a file imports. */
export interface PackageImport {
  specifier: string;
  line: number;
  column: number;
  /** A TypeScript `import type` / `export type … from`, satisfied by `@types/x`. */
  typeOnly: boolean;
}

const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);

/** The unquoted text of a string literal node, or undefined. */
function stringValue(n: ASTNode | undefined, source: string): string | undefined {
  if (!n || !/string/.test(n.type)) return undefined;
  return textOf(source, n).replace(/^[`'"]|[`'"]$/g, '');
}

/** The single string argument of a call, when it is a literal. */
function soleStringArgument(call: ASTNode, source: string): string | undefined {
  const args = call.children?.find((c) => c.type === 'arguments');
  const values = (args?.children ?? []).filter((c) => !['(', ')', ','].includes(c.type));
  return values.length === 1 ? stringValue(values[0], source) : undefined;
}

/**
 * Every module specifier one parsed file imports: TS `import … from`, `export …
 * from`, `require('x')` and `import('x')` with a literal argument; Go
 * `import_spec` paths.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @returns The specifiers, in source order.
 */
export function findPackageImports(root: ASTNode, source: string, language: string): PackageImport[] {
  const out: PackageImport[] = [];
  const add = (n: ASTNode, specifier: string | undefined, typeOnly = false): void => {
    if (specifier) out.push({ specifier, line: n.location.start.line, column: n.location.start.column + 1, typeOnly });
  };
  const visit = (n: ASTNode): void => {
    if (language === 'go') {
      if (n.type === 'import_spec') add(n, stringValue(n.children?.find((c) => /string/.test(c.type)), source));
    } else if (n.type === 'import_statement' || n.type === 'export_statement') {
      const from = n.children?.find((c) => c.type === 'string');
      const typeOnly = /^(import|export)\s+type\b/.test(textOf(source, n));
      add(n, stringValue(from, source), typeOnly);
    } else if (n.type === 'call_expression') {
      const callee = n.children?.[0];
      if (callee && (callee.type === 'import' || (callee.type === 'identifier' && textOf(source, callee) === 'require'))) {
        add(n, soleStringArgument(n, source));
      }
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(root);
  return out;
}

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

/** Reads a JSON or text file, or null. */
function readText(p: string): string | null {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

/** What a directory's package.json files declare, from it up to the root. */
interface Manifests {
  /** Whether any package.json was found. */
  found: boolean;
  declared: Set<string>;
}

/**
 * Judges package imports against their manifests, caching per directory.
 */
export class DependencyJudge {
  private readonly byDir = new Map<string, Manifests>();
  private readonly goByDir = new Map<string, { module: string; requires: string[] } | null>();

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

  /** The nearest go.mod's module path and requires, from `dir` upward. */
  private goModule(dir: string): { module: string; requires: string[] } | null {
    if (this.goByDir.has(dir)) return this.goByDir.get(dir) ?? null;
    const text = readText(path.join(dir, 'go.mod'));
    const module = text === null ? null : parseGoModulePath(text);
    const parent = path.dirname(dir);
    const result = module ? { module, requires: parseGoRequires(text ?? '') } : parent === dir ? null : this.goModule(parent);
    this.goByDir.set(dir, result);
    return result;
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

  /**
   * The undeclared module path of a Go import, or null when the standard
   * library, the importing module or a go.mod `require` provides it.
   * @param file - The importing file's absolute path.
   * @param imp - The import.
   * @returns The import path when undeclared, else null.
   */
  /**
   * The package an import names that its manifest does not declare, with the
   * manifest that was read (null when the language has one manifest per module
   * and the message need not name it), or null when the import is declared,
   * exempt, or cannot be judged. Which manifest governs is the language's
   * convention: go.mod for Go, the nearest package.json for TS/JS.
   * @param file - The importing file's absolute path.
   * @param imp - The import, with the language it was read in.
   * @param projectRoot - The audited root, for naming the manifest relative to it.
   * @returns The undeclared package and its manifest, else null.
   */
  undeclared(file: string, imp: PackageImport & { language: string }, projectRoot: string): { name: string; manifest: string | null } | null {
    if (imp.language === 'go') {
      const name = this.undeclaredGo(file, imp);
      return name ? { name, manifest: null } : null;
    }
    const name = this.undeclaredTs(file, imp);
    if (!name) return null;
    const found = nearestPackageJson(path.dirname(file));
    const rel = found ? path.relative(projectRoot, found) : null;
    return { name, manifest: found ? (rel!.startsWith('..') ? found : rel) : 'package.json' };
  }

  /**
   * A Go import's package when the governing go.mod neither is that module nor
   * requires it. The standard library (no dot in the first path element), cgo's
   * `C`, and a file with no governing go.mod are not judged.
   * @param file - The importing file's absolute path.
   * @param imp - The import.
   * @returns The undeclared import path, else null.
   */
  undeclaredGo(file: string, imp: PackageImport): string | null {
    const spec = imp.specifier;
    // Paths whose first element has no dot are reserved for the standard library.
    if (GO_STDLIB_PACKAGES.has(spec) || spec === 'C' || !spec.split('/')[0].includes('.')) return null;
    const mod = this.goModule(path.dirname(file));
    if (!mod) return null;
    const provides = (m: string): boolean => spec === m || spec.startsWith(`${m}/`);
    if (provides(mod.module) || mod.requires.some(provides)) return null;
    return spec;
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
  let inPackages = false;
  for (const raw of (yaml ?? '').split('\n')) {
    if (/^packages\s*:/.test(raw)) { inPackages = true; continue; }
    if (inPackages && /^\S/.test(raw)) inPackages = false;
    const item = inPackages ? /^\s*-\s*['"]?([^'"#]+?)['"]?\s*(#.*)?$/.exec(raw) : null;
    if (item) out.push(item[1]);
  }
  return out.filter((p) => !p.startsWith('!'));
}

/**
 * The package names of a workspace root's members. A pattern is a directory or
 * a directory ending in `/*` (or `/**`, read one level deep); members are the
 * directories holding a named package.json.
 */
function workspaceMembers(dir: string, workspaces: unknown): string[] {
  const names: string[] = [];
  for (const pattern of workspacePatterns(dir, workspaces)) {
    const base = pattern.replace(/\/\*\*?$/, '');
    if (base.includes('*')) continue;
    const dirs = pattern === base ? [path.join(dir, base)] : subdirectories(path.join(dir, base));
    for (const d of dirs) {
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

/** The immediate subdirectories of `dir`. */
function subdirectories(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => path.join(dir, e.name));
  } catch {
    return [];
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
  } catch {
    return [];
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
