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
import type { PackageImport } from '../../facts/imports.js';
import type { DependencyJudgement } from '../languageSupportTypes.js';
import { readText } from '../readText.js';
import { parseGoModulePath, parseGoRequires } from './goModules.js';
import { GO_STDLIB_PACKAGES } from './goResolution.js';

/** Go: the governing go.mod (module path and requires), caching per directory. */
export class GoDependencyJudge implements DependencyJudgement {
  private readonly goByDir = new Map<string, { module: string; requires: string[] } | null>();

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
   * The module path a Go import names that its go.mod neither is nor requires.
   * @param file - The importing file's absolute path.
   * @param imp - The import.
   * @returns The import path (no manifest named: one go.mod per module), else null.
   */
  undeclared(file: string, imp: PackageImport): { name: string; manifest: string | null } | null {
    const name = this.undeclaredGo(file, imp);
    return name ? { name, manifest: null } : null;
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
