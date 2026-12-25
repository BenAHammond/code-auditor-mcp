/**
 * Shared receiver-resolution helpers for the phase model — Spec 69 §10 (S1).
 *
 * The full cross-file resolver that once lived here (a layered fixed point
 * ending in `resolveCorpusReceivers`) has been deleted: the phase model
 * (`runPhaseModel` → `computeReceiverProvenance` / `classifyBuildProvenance`)
 * is the only live resolution surface. What remains is the shared, format-free
 * machinery that resolution surface is built from:
 *
 *   • module shape — `collectExports` / `resolveSpecifier` (in-repo specifier
 *     resolution without a name-list fallback), and the `FileProvenance` /
 *     `FileExports` / `UnresolvedImport` types the phase files carry.
 *   • within-file provenance — `computeTsWithinFileProvenance`, the fixed-point
 *     seed for the phase model's `within-file-provenance` file producer (Spec 70
 *     Item 4) and the byte-identical parity reference pinned by
 *     `spec70-ts-within-file-parity.spec.ts`.
 *   • the three-way disposition — `isProvablyNonDbDeclaration` (the
 *     proven-not-a-handle gate) and `describeUnprovenReceiver` /
 *     `describeReceiverClause` (the cannot-fire surface), shared by both the
 *     TS and Go classifiers in one function instead of the four historical
 *     copies.
 *
 * A receiver whose DB-ness cannot be resolved is never silently provenanced; it
 * is surfaced as an `UnprovenQueryReceiver` and reported `cannot-fire`, never
 * `clean` (§10 coverage parity).
 */

import { vocabularyOf } from '../vocabulary.js';
import { findInstalledPackage } from '../../utils/installedPackage.js';
import type { AST, LanguageAdapter } from '../types.js';
import type { ProvenanceEvidence } from '../provenance/provenance.js';
import {
  buildBindingEnv,
  classifyRootIdentifier,
  type RootResolutionEnv,
  type SpecifierResolution,
  type HeritageFieldResolver,
} from '../provenance/receiverRoot.js';
import { readClassFieldTypes, type HeritageClassDecl, type HeritageTypeParam } from './dtsClassFields.js';
import path from 'node:path';
import type { ImportAliases } from '../languageSupportTypes.js';
import { inRepoFileSet } from '../receiverResolution.js';

/** tsconfig `paths` mapping (pattern → target patterns) plus `baseUrl`. */
export type TsconfigPathMap = ImportAliases;
import { governingTsconfigPaths } from './importClassification.js';
import { existsSync, readFileSync, statSync } from 'node:fs';

/** The set of extensions tried when resolving an extension-less specifier. */
const RESOLVE_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.d.ts',
];

const INDEX_BASENAMES = RESOLVE_EXTENSIONS.map((ext) => `index${ext}`);

/**
 * NodeNext ESM convention: a `.js`/`.jsx` specifier names the compiled output,
 * while the source lives under the matching TypeScript extension. When the
 * literal compiled file is absent, rewrite the JS extension to each TS source
 * extension so `import './types.js'` resolves to `./types.ts`. `.mjs`/`.cjs`
 * are deliberately left out: their correct targets (`.mts`/`.cts`) sit outside
 * `RESOLVE_EXTENSIONS`, so mapping them to `.ts` would be wrong (and mapping
 * them to extensions the file walker never indexes would be dead).
 */
const JS_TO_TS_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  '.js': ['.ts', '.tsx', '.d.ts'],
  '.jsx': ['.tsx', '.ts', '.d.ts'],
};

/**
 * Resolve an import specifier through the one specifier-resolution seam (Spec 70
 * B1). Four specifier kinds answer here:
 *   • relative (`./x`, `../x`) — resolved against the importer's directory.
 *   • `@/`/`~/` alias — mapped against `projectRoot`, then its `src`/`app`.
 *   • bare — a bare specifier matching a tsconfig-`paths` pattern maps to an
 *     in-repo file; otherwise it resolves to a node_modules vendor declaration
 *     (`.d.ts` / `package.json` `types`) when one exists.
 *   • nothing else resolves → `unresolved`.
 *
 * @param specifier the import specifier text to resolve
 * @param importerPath the absolute path of the importing file
 * @param filesByPath the set of known in-repo file paths (extension-resolved)
 * @param projectRoot the project root for `@/`/`~/` alias + vendor resolution, optional
 * @param tsconfig the project's tsconfig `paths`/`baseUrl` mapping, optional
 * @returns a tagged `SpecifierResolution` — `in-repo` (an in-repo file whose
 *   export chain is not walked here), `vendor` (a node_modules declaration), or
 *   `unresolved` (neither).
 */
export function resolveSpecifier(
  specifier: string,
  importerPath: string,
  filesByPath: ReadonlySet<string>,
  projectRoot?: string,
  tsconfig?: TsconfigPathMap,
): SpecifierResolution {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const base = path.resolve(path.dirname(importerPath), specifier);
    const rel = resolveFile(base, filesByPath);
    return rel ? { kind: 'in-repo', path: rel } : { kind: 'unresolved' };
  }

  // The tsconfig governing the importer first: a monorepo app's own config
  // (`apps/web/tsconfig.json` mapping `@/*` to `./src/*`) resolves its aliases
  // from its own directory, as tsc does.
  if (projectRoot) {
    const governing = governingTsconfigPaths(importerPath, projectRoot);
    if (governing) {
      const viaGoverning = resolveViaTsconfigPaths(specifier, governing.base, governing.paths, undefined, filesByPath);
      if (viaGoverning) return { kind: 'in-repo', path: viaGoverning };
    }
  }

  // Alias specifiers (`@/x`, `~/x`) map to the project root, then its src/app.
  if (specifier.startsWith('@/') || specifier.startsWith('~/')) {
    const rel = specifier.slice(2);
    const roots = [projectRoot, projectRoot && path.join(projectRoot, 'src'), projectRoot && path.join(projectRoot, 'app')].filter(Boolean) as string[];
    for (const root of roots) {
      const resolved = resolveFile(path.join(root, rel), filesByPath);
      if (resolved) return { kind: 'in-repo', path: resolved };
    }
    return { kind: 'unresolved' };
  }

  // Bare specifier → tsconfig-`paths` alias first, else node_modules vendor.
  if (projectRoot && tsconfig?.paths) {
    const viaTsconfig = resolveViaTsconfigPaths(specifier, projectRoot, tsconfig.paths, tsconfig.baseUrl, filesByPath);
    if (viaTsconfig) return { kind: 'in-repo', path: viaTsconfig };
  }
  if (projectRoot) {
    const vendor = resolveVendorSpecifier(specifier, importerPath);
    if (vendor) return { kind: 'vendor', path: vendor };
  }
  return { kind: 'unresolved' };
}

/** Resolve a bare specifier through tsconfig `compilerOptions.paths` patterns. */
function resolveViaTsconfigPaths(
  specifier: string,
  projectRoot: string,
  paths: Readonly<Record<string, readonly string[]>>,
  baseUrl: string | undefined,
  filesByPath: ReadonlySet<string>,
): string | null {
  for (const [pattern, targets] of Object.entries(paths)) {
    const star = pattern.indexOf('*');
    if (star === -1) {
      // Exact key (no wildcard): `"db": ["./db/index.ts"]`.
      if (specifier !== pattern) continue;
      for (const target of targets) {
        const resolved = resolveFile(path.resolve(projectRoot, baseUrl ?? '.', target), filesByPath);
        if (resolved) return resolved;
      }
      continue;
    }
    // Wildcard: `"@/*": ["src/*"]` — match `prefix` + capture + `suffix`.
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) continue;
    const matched = specifier.slice(prefix.length, specifier.length - suffix.length);
    for (const target of targets) {
      const replaced = target.replace('*', matched);
      const resolved = resolveFile(path.resolve(projectRoot, baseUrl ?? '.', replaced), filesByPath);
      if (resolved) return resolved;
    }
  }
  return null;
}

/** Resolve a bare specifier to a node_modules vendor declaration, if one
 *  exists: the package Node would load from the importer (up past the audit
 *  root, as Node does), then its declaration entry. */
function resolveVendorSpecifier(specifier: string, importerPath: string): string | null {
  if (specifier.startsWith('node:')) return null; // Node builtins have no vendor `.d.ts`
  const pkgRoot = findInstalledPackage(specifier, path.dirname(importerPath));
  return pkgRoot ? resolveVendorDeclaration(pkgRoot) : null;
}

/**
 * The declaration file a `types` path names, as TypeScript resolves it: the
 * file itself, else that path plus `.d.ts`, else a directory's `index.d.ts`
 * (`"types": "bindings/node"` names a directory).
 *
 * @param decl - The absolute path the `types` field gives.
 * @returns The declaration file, or null when none of those exists.
 */
function declarationFileAt(decl: string): string | null {
  for (const candidate of [decl, `${decl}.d.ts`, path.join(decl, 'index.d.ts')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** The `.d.ts` entry for a node_modules package root: `types` field, else `index.d.ts`. */
function resolveVendorDeclaration(pkgRoot: string): string | null {
  const pkgJson = path.join(pkgRoot, 'package.json');
  try {
    const parsed = JSON.parse(readFileSync(pkgJson, 'utf-8')) as { types?: unknown; typings?: unknown };
    const types = typeof parsed.types === 'string' ? parsed.types : typeof parsed.typings === 'string' ? parsed.typings : undefined;
    const decl = types ? declarationFileAt(path.join(pkgRoot, types)) : null;
    if (decl) return decl;
  } catch {
    // no package.json (or unparseable) — fall through to `index.d.ts`.
  }
  const idx = path.join(pkgRoot, 'index.d.ts');
  return existsSync(idx) ? idx : null;
}

// ── Form-3 heritage declaration reader (Spec 70 Q3, Item 1) ─────────────────



/** Escape a literal for interpolation into a `RegExp` — the type-parameter
 *  names become word-boundary alternatives. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}



/** Substitute the declared field type's type-parameter references with the
 *  heritage's type arguments (or the declared default when an argument is absent).
 *  A single combined word-boundary pass avoids chained substitution (a replacement
 *  that is itself another parameter's name). Returns null (abstain) when the
 *  declared type references a parameter that has neither an argument nor a
 *  declared default — never a guessed clean. */
function substituteTypeParams(
  declared: string,
  typeParams: readonly HeritageTypeParam[],
  args: readonly string[],
): string | null {
  if (typeParams.length === 0) return declared;
  const names = typeParams.map((p) => p.name);
  const pattern = names.map(escapeRegExp).sort((a, b) => b.length - a.length).join('|');
  const re = new RegExp(`\\b(?:${pattern})\\b`, 'g');
  let ok = true;
  const result = declared.replace(re, (m) => {
    const idx = names.indexOf(m);
    const replacement = args[idx] ?? typeParams[idx].default;
    if (replacement === null || replacement === undefined) {
      ok = false;
      return m;
    }
    return replacement;
  });
  return ok ? result : null;
}

/** Build the heritage field resolver for a project: given a base class name, its
 *  type arguments, and a `this.<field>` name, resolve the field's declared type
 *  from the base class's `.d.ts` in the project's declared dependencies. Each
 *  declared package is tried in turn (the base class may be an ambient global from
 *  any of them — `@cloudflare/workers-types`, the `agents` SDK, …), its vendor
 *  declaration resolved through the same `resolveVendorSpecifier` seam the import
 *  path uses (with a synthetic importer at the project root, since an ambient
 *  class carries no real importing file). Returns null when no declared dependency
 *  ships a `.d.ts` that declares the base class — which is every pinned clone, none
 *  of which carries `node_modules` — so the classifier abstains. Results are
 *  cached per base class name.
 *
 * @param projectRoot the project root the resolver walks for vendor declarations
 * @param declaredTypePackages the project's declared dependency packages
 * @returns a resolver returning a field's declared type (or null to abstain),
 *   or null when either argument is absent
 */
export function makeHeritageResolver(
  projectRoot: string | undefined,
  declaredTypePackages: ReadonlySet<string> | undefined,
): HeritageFieldResolver | null {
  if (!projectRoot || !declaredTypePackages || declaredTypePackages.size === 0) return null;
  const importer = path.join(projectRoot, 'index.ts');
  const cache = new Map<string, HeritageClassDecl | null>();
  return (base, field, args) => {
    let decl = cache.get(base);
    if (decl === undefined) {
      decl = null;
      for (const pkg of declaredTypePackages) {
        const dts = resolveVendorSpecifier(pkg, importer);
        if (!dts) continue;
        const found = readClassFieldTypes(dts, base);
        if (found) {
          decl = found;
          break;
        }
      }
      cache.set(base, decl);
    }
    if (!decl) return null;
    const declared = decl.fields.get(field);
    if (declared === undefined) return null;
    return substituteTypeParams(declared, decl.typeParams, args);
  };
}

/** Resolve a base path (with or without extension) to a known in-repo file. */
function resolveFile(base: string, filesByPath: ReadonlySet<string>): string | null {
  const candidates: string[] = [base, ...RESOLVE_EXTENSIONS.map((e) => base + e)];
  // NodeNext: a `.js`/`.jsx` specifier whose literal file is absent resolves to
  // the TS source under the matching extension (see JS_TO_TS_EXTENSIONS above).
  const ext = path.extname(base);
  const tsAliases = JS_TO_TS_EXTENSIONS[ext];
  if (tsAliases) {
    const stem = base.slice(0, -ext.length);
    candidates.push(...tsAliases.map((e) => stem + e));
  }
  for (const candidate of candidates) {
    if (filesByPath.has(candidate)) return candidate;
    for (const idx of INDEX_BASENAMES) {
      if (filesByPath.has(path.join(candidate, idx))) return path.join(candidate, idx);
    }
  }
  return null;
}

// ── S5a/S5e — three-way receiver disposition (Spec 69 §10) ────────────────────
//
// Every query-shaped call site gets an explicit disposition on its receiver's
// *root*, not on its callee's method name:
//   • handle     — the root resolves to a DB handle (package import, DB-handle
//                  type, wrapper, or form-5 function return). The finding path
//                  extracts it; no coverage offset.
//   • not-handle — the root resolves to something *definitively* not a DB handle:
//                  an ambient global (no binding in the file's scope chain), a
//                  non-DB package import, a literal / primitive / array, or a
//                  non-DB constructor (`new URLSearchParams()`). `clean` is the
//                  *correct* outcome here — not a silent one.
//   • unproven   — the root resolves to something indeterminate: an `any`/`unknown`
//                  type, an un-annotated parameter, an un-annotated factory return,
//                  or an undeclared `this.<field>`. This is the cannot-fire surface.
//
// The method-name list is only a *candidacy* filter (which calls to examine), not
// the disposition: `Array.map()`, `path.join()`, `page.locator()`, and
// `params.set()` all clear the candidacy filter but their roots resolve to
// not-a-handle, so they are `clean` — the mirror of the defect that previously
// reported cannot-fire on the strength of the method name alone.

/**
 * True when `name` resolves to a definitively non-DB root under the file's own
 * bindings (the `not-handle` disposition). A name that resolves to `unproven`
 * (an un-annotated factory return, an `any`-typed declaration, an un-annotated
 * parameter) returns false — it is *unknown*, not provably non-DB.
 *
 * @param name the bare root identifier to classify
 * @param ast the parsed file AST
 * @param adapter the language adapter used to build the binding environment
 * @param sourceCode the file source text
 * @returns true when `name` classifies `not-handle`, false when `unproven` or a handle
 */
export function isProvablyNonDbDeclaration(
  name: string,
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode = '',
): boolean {
  const bindings = buildBindingEnv(ast, adapter, sourceCode);
  const env: RootResolutionEnv = { catalog: vocabularyOf(adapter, 'receiverInference').handleCatalog, provenance: new Map(), bindings, adapter, sourceCode };
  return classifyRootIdentifier(name, env) === 'not-handle';
}

