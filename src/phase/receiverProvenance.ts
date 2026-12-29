/**
 * Spec 70 Item 4 (2a) — the `receiver-provenance` corpus producer.
 *
 * Re-derives the cross-file DB-receiver provenance fixed point from the four
 * additive file facts (`within-file-provenance`, `import-specifiers`,
 * `export-symbols`, `go-package-bindings`) with no AST and no second parse. This
 * is the phase-side replacement for `resolveCorpusReceivers`' `fileProvenance` +
 * `unresolvedImports` halves: per-file DB-provenanced identifiers the four
 * receiver consumers read, plus the unresolved DB-looking imports the
 * `cannot-fire` diagnostic names.
 *
 * The fixed point mirrors the legacy resolver's Phase 1/2/3 + the
 * unresolved-import pass, but rehydrates the extract projections through the
 * same seam the file producer extracted them with
 * (`resolutionFor(format).classify(extract, …)`), so each file's within-file
 * provenance is computed once, from its projection, by construction.
 */

import path from 'node:path';
import { supportForFile } from './languageSupport.js';
import type { WithinFileProvenanceFact, FileScopedProvenanceProjection, PackageScopedProvenanceProjection, ProvenanceEvidenceFact } from '../facts/provenance.js';
import type { ImportSpecifiersFact, ExportSymbolFact } from '../facts/imports.js';
import type { GoPackageBindingFact, GoPackageBinding } from '../facts/packageBindings.js';
import { type ProvenanceEvidence } from '../languages/provenance/provenance.js';
import { resolutionFor, type WithinFileProvenanceExtract, type PackageScopedProvenanceExtract } from '../languages/provenance/handleIdentification.js';
import { type FileScopedProvenanceExtract } from '../core/provenance/fileScopedProvenance.js';
import { inRepoFileSet, type FileProvenance, type FileExports, type UnresolvedImport } from '../languages/receiverResolution.js';
import type { ImportAliases } from '../languages/languageSupportTypes.js';
import type { SpecifierResolution } from '../core/provenance/rootClassification.js';
import type { PackageBinding } from '../languages/provenance/receiverModel.js';
import { bindingFromFact } from '../languages/provenance/receiverModel.js';

// ── Rehydrators — fact → the seam's classify input, no translation ───────────

/** Rehydrate a `ProvenanceEvidenceFact` (type) back to `ProvenanceEvidence`
 *  (interface). The `reason` cast is lossless (a string-literal union at runtime);
 *  `chain` is copied so the interface's mutable array never aliases the fact's
 *  `readonly` one. `packageName` and `callResultIsData` are set only when the
 *  fact carries them.
 *
 * @param f the serialized `ProvenanceEvidenceFact` to rehydrate
 * @returns the interface-form `ProvenanceEvidence`
 */
export function evidenceFromFact(f: ProvenanceEvidenceFact): ProvenanceEvidence {
  const base: ProvenanceEvidence = { identifier: f.identifier, reason: f.reason, source: f.source, chain: [...f.chain] };
  if (f.packageName !== undefined) base.packageName = f.packageName;
  if (f.callResultIsData) base.callResultIsData = true;
  if (f.sqlParams && f.sqlParams.length > 0) base.sqlParams = [...f.sqlParams];
  return base;
}


/** A `GoPackageBindingDetail` as the `PackageBinding` the Go classifier reads.
 *  The detail is the §4 serializable projection of that interface
 *  (`GoPackageValueDescriptor` mirrors `GoValueDescriptor`), so it is
 *  assignable as is. */
function goBindingFromFact(b: GoPackageBinding['binding']): PackageBinding {
  return b;
}

/** The TS extract's two non-serializable members (`seeds` Map, `localFunctions`
 *  Set) are the only fields that need re-projection; the four array fields are
 *  already the closed object-literal `type`s the classifier reads, passed through
 *  verbatim. */
function fileScopedFromFact(p: FileScopedProvenanceProjection): FileScopedProvenanceExtract {
  return {
    seeds: new Map(p.seeds.map((e) => [e.identifier, evidenceFromFact(e)])),
    bindings: new Map(p.bindings.map((b) => [b.name, bindingFromFact(b)])),
    localFunctions: new Set(p.localFunctions),
    propagationRules: p.propagationRules,
    wrapperFunctions: p.wrapperFunctions,
    wrapperClasses: p.wrapperClasses,
    returningFunctions: p.returningFunctions,
    interfaceFields: new Map(
      p.interfaceFields.map((i) => [i.name, new Map(i.fields.map((f) => [f.name, f.typeText]))]),
    ),
  };
}

/** The Go extract's two Maps, rebuilt from their `{name, …}` pair arrays. */
function packageScopedFromFact(p: PackageScopedProvenanceProjection): PackageScopedProvenanceExtract {
  return {
    imports: new Map(p.imports.map((i) => [i.name, i.source])),
    bindings: new Map(p.bindings.map((b) => [b.name, goBindingFromFact(b.binding)])),
  };
}

/** Rehydrate one file's within-file-provenance fact into its model's extract,
 *  tagged by binding scope so `classify` correlates it back to the owning implementation.
 *  The union is opened by its payload, as a Rust `match` would. */
export function rehydrateWithinFileProvenance(fact: WithinFileProvenanceFact): WithinFileProvenanceExtract {
  if ('packageScoped' in fact) return { kind: 'package-scoped', projection: packageScopedFromFact(fact.packageScoped) };
  return { kind: 'file-scoped', projection: fileScopedFromFact(fact.fileScoped) };
}

/**
 * The file-scoped projection of a within-file fact (bindings that are the
 * file's own), or null when the fact's bindings are package-scoped.
 *
 * @param fact - One file's within-file-provenance fact.
 * @returns Its file-scoped projection, or null.
 */
export function fileScopedProjection(fact: WithinFileProvenanceFact): FileScopedProvenanceProjection | null {
  return 'fileScoped' in fact ? fact.fileScoped : null;
}

/**
 * The package-scoped extract of a within-file fact (bindings shared across
 * its package), rehydrated, or null when the fact's bindings are its file's own.
 *
 * @param fact - One file's within-file-provenance fact.
 * @returns Its package-scoped extract, or null.
 */
export function packageScopedExtract(fact: WithinFileProvenanceFact): PackageScopedProvenanceExtract | null {
  return 'packageScoped' in fact ? packageScopedFromFact(fact.packageScoped) : null;
}

/**
 * The file-scoped extract of a within-file fact, rehydrated, or null when the
 * fact's bindings are package-scoped.
 *
 * @param fact - One file's within-file-provenance fact.
 * @returns Its file-scoped extract, or null.
 */
export function fileScopedExtract(fact: WithinFileProvenanceFact): FileScopedProvenanceExtract | null {
  return 'fileScoped' in fact ? fileScopedFromFact(fact.fileScoped) : null;
}

/**
 * Group the per-file `go-package-bindings` facts by directory and merge
 * first-wins — the exact `buildGoPackageBindingsByDir` + `buildGoPackageBindings`
 * composition the legacy Go arm fed its classify call, rebuilt with no AST.
 *
 * @param packageBindingFacts The per-file package-scope binding facts.
 * @returns Package directory → its merged name → binding table.
 */
export function groupPackageBindingsByScope(
  packageBindingFacts: readonly GoPackageBindingFact[],
): Map<string, ReadonlyMap<string, PackageBinding>> {
  const byDir = new Map<string, Map<string, PackageBinding>>();
  for (const f of packageBindingFacts) {
    // Keyed by the binding scope the consumers look the file up by.
    const dir = supportForFile(f.file).bindingScope(f.file) ?? f.file;
    let map = byDir.get(dir);
    if (!map) {
      map = new Map();
      byDir.set(dir, map);
    }
    for (const { name, binding } of f.bindings) {
      if (!map.has(name)) map.set(name, goBindingFromFact(binding));
    }
  }
  return byDir;
}

// ── The fixed point ──────────────────────────────────────────────────────────

/** The `moduleEvidence` the legacy fixed point seeds cross-file imports with.
 *  Replicated (not imported — it is private in receiverResolution.ts) so the
 *  evidence string is byte-identical. */
function moduleEvidence(identifier: string, source: string, exported?: ProvenanceEvidence): ProvenanceEvidence {
  return {
    identifier,
    reason: 'module',
    source: `import from ${source} (in-repo declaration)`,
    chain: [],
    // An imported data-returning wrapper is still one: a call to it yields rows.
    ...(exported?.callResultIsData ? { callResultIsData: true as const } : {}),
    // An imported wrapper's SQL parameter positions are its callers' to check.
    ...(exported?.sqlParams && exported.sqlParams.length > 0 ? { sqlParams: [...exported.sqlParams] } : {}),
  };
}

/** True when some name's learned SQL parameter positions differ between two
 *  passes — a wrapper that learned a forwarded position must re-seed importers
 *  even when no name was added. */
function sqlParamsGrew(
  prev: ReadonlyMap<string, ProvenanceEvidence>,
  next: ReadonlyMap<string, ProvenanceEvidence>,
): boolean {
  for (const [name, evidence] of next) {
    if ((evidence.sqlParams ?? []).join(',') !== (prev.get(name)?.sqlParams ?? []).join(',')) return true;
  }
  return false;
}

/** Re-derive one file's exported DB-provenanced names from the `export-symbols`
 *  fact and the file's provenance — the `exportedProvenancedNames` mirror that
 *  reads the serializable export set instead of walking the AST. */
function exportedProvenancedNames(
  file: string,
  exports: readonly ExportSymbolFact[],
  provenance: ReadonlyMap<string, ProvenanceEvidence>,
): Set<string> {
  const out = new Set<string>();
  for (const ex of exports) {
    if (ex.file !== file) continue;
    if (ex.name === '*') continue; // export * is handled by the module-level star
    // Provenance is the local binding's; importers ask by the exported name
    // (`export { q as runQuery }`), or by `default` for the default export.
    if (!provenance.has(ex.name)) continue;
    out.add(ex.exported ?? ex.name);
    if (ex.isDefault) out.add('default');
  }
  return out;
}

/** The local binding a module exports as `name`: `export { q as runQuery }` exports
 *  runQuery as q; `export default q` and `export { q as default }` export default as q. */
function localBinding(exports: readonly ExportSymbolFact[], name: string): string {
  const ex = exports.find((e) => !e.source && e.name !== '*'
    && (name === 'default' ? e.isDefault || e.exported === 'default' : !e.isDefault && (e.exported ?? e.name) === name));
  return ex?.name ?? name;
}

/** The cross-file fixed-point core. Re-derives `fileProvenance` / `fileExports` /
 *  `unresolvedImports` from the four file facts, mirroring
 *  `resolveReceiverProvenance` Phase 1 (within-file) → Phase 2 (exported names) →
 *  Phase 3 (≤20-iteration cross-file fixed point) → the unresolved-import pass.
 *
 *  `filesByPath` is derived from the within-file-provenance facts themselves —
 *  they are exactly the parsed code files the legacy pass resolved against, and
 *  only TS/JS specifiers are ever resolved (`RESOLVE_EXTENSIONS`), so the Go
 *  test-file exemption in the producer is invisible to specifier resolution.
 *
 * @param withinFacts the `within-file-provenance` facts (one per code file)
 * @param importFacts the `import-specifiers` facts (one per import statement)
 * @param exportFacts the `export-symbols` facts (one per exported symbol)
 * @param packageBindingFacts the `go-package-bindings` facts (one per Go file)
 * @param resolution the specifier-resolution inputs, all optional:
 *   `projectRoot` — the corpus root (for `@/`/`~/` alias + tsconfig-`paths` +
 *   vendor specifiers); `tsconfig` — the project's tsconfig `paths`/`baseUrl`,
 *   for bare-specifier alias resolution (Spec 70 B1); `scoped` — true for a
 *   scoped (changed/files/git) run (`PhaseInfra.scoped`): the parsed files are
 *   only the scope, so the unresolved-import pass resolves against the
 *   repository on disk — an in-repo target outside the scope is not
 *   "unresolved". Absent/false = whole repository (unchanged);
 *   `declaredTypePackages` — the project's declared type packages, so a
 *   wrapper's handle sink can prove its receiver by declared type
 *   (`db: D1Database`).
 * @returns the fixed-point provenance maps + unresolved imports, in the legacy
 *   `FileProvenance`/`FileExports`/`UnresolvedImport` types (the parity assertion
 *   compares these directly against `resolveReceiverProvenance`)
 */
export function computeReceiverProvenance(
  withinFacts: readonly WithinFileProvenanceFact[],
  importFacts: readonly ImportSpecifiersFact[],
  exportFacts: readonly ExportSymbolFact[],
  packageBindingFacts: readonly GoPackageBindingFact[],
  resolution: { projectRoot?: string; tsconfig?: ImportAliases; scoped?: boolean; declaredTypePackages?: ReadonlySet<string> } = {},
): { fileProvenance: FileProvenance; fileExports: FileExports; unresolvedImports: UnresolvedImport[] } {
  const { projectRoot, tsconfig, scoped, declaredTypePackages } = resolution;
  // A wrapper's handle sink may prove its receiver by declared type.
  const typeEnv = declaredTypePackages ? { declaredTypePackages } : undefined;
  const filesByPath = new Set(withinFacts.map((f) => f.file));
  const goBindings = groupPackageBindingsByScope(packageBindingFacts);

  const importsByFile = new Map<string, ImportSpecifiersFact[]>();
  for (const imp of importFacts) {
    const list = importsByFile.get(imp.file) ?? [];
    list.push(imp);
    importsByFile.set(imp.file, list);
  }
  const exportsByFile = new Map<string, ExportSymbolFact[]>();
  for (const ex of exportFacts) {
    const list = exportsByFile.get(ex.file) ?? [];
    list.push(ex);
    exportsByFile.set(ex.file, list);
  }

  // Phase 1 — within-file provenance only (package + type + propagation + wrapper).
  const fileProvenance: FileProvenance = new Map();
  for (const fact of withinFacts) {
    const extract = rehydrateWithinFileProvenance(fact);
    fileProvenance.set(
      fact.file,
      resolutionFor(fact.format).classify(extract, new Map(), goBindings.get(path.dirname(fact.file)), typeEnv),
    );
  }

  // Phase 2 — exported provenanced names.
  const fileExports: FileExports = new Map();
  for (const fact of withinFacts) {
    fileExports.set(fact.file, exportedProvenancedNames(fact.file, exportsByFile.get(fact.file) ?? [], fileProvenance.get(fact.file)!));
  }

  // Phase 3 — fixed point over cross-file imports.
  const MAX_ITERATIONS = 20;
  for (let iter = 0; iter < MAX_ITERATIONS; iter++) {
    let changed = false;
    for (const fact of withinFacts) {
      const file = fact.file;
      const extraSeeds = new Map<string, ProvenanceEvidence>();
      for (const imp of importsByFile.get(file) ?? []) {
        const target = resolveImport(imp.source, file, filesByPath, projectRoot, tsconfig);
        if (target.kind !== 'in-repo') continue;
        const targetExports = fileExports.get(target.path);
        if (!targetExports || targetExports.size === 0) continue;
        for (const spec of imp.specifiers) {
          const localName = spec.alias ?? spec.name;
          // Namespace import (`import * as db from './x'`) — provenanced when the
          // module exports ANY provenanced name (it re-exposes DB handles).
          if (spec.isNamespace) {
            if (!extraSeeds.has(localName)) extraSeeds.set(localName, moduleEvidence(localName, imp.source));
            continue;
          }
          const exportedName = spec.name;
          const exportKey = targetExports.has(exportedName) ? exportedName : spec.isDefault && targetExports.has('default') ? 'default' : null;
          if (exportKey !== null) {
            const exported = fileProvenance.get(target.path)?.get(localBinding(exportsByFile.get(target.path) ?? [], exportKey));
            if (!extraSeeds.has(localName)) extraSeeds.set(localName, moduleEvidence(localName, imp.source, exported));
          }
        }
      }
      if (extraSeeds.size === 0) continue;

      const prev = fileProvenance.get(file)!;
      const extract = rehydrateWithinFileProvenance(fact);
      const next = resolutionFor(fact.format).classify(extract, extraSeeds, goBindings.get(path.dirname(file)), typeEnv);
      // Recompute exports against the new provenance; a changed export set
      // propagates further on a later iteration.
      const nextExports = exportedProvenancedNames(file, exportsByFile.get(file) ?? [], next);
      const prevExports = fileExports.get(file)!;
      let exportChanged = nextExports.size !== prevExports.size;
      if (!exportChanged) {
        for (const n of nextExports) if (!prevExports.has(n)) { exportChanged = true; break; }
      }
      if (next.size > prev.size || exportChanged || sqlParamsGrew(prev, next)) {
        fileProvenance.set(file, next);
        fileExports.set(file, nextExports);
        changed = true;
      }
    }
    if (!changed) break;
  }

  // Collect unresolved imports for the cannot-fire report. "Unresolved" means
  // the specifier names no in-repo file — a repository question. On a scoped run
  // the parsed set is only the scope, so an import of an existing file outside
  // the diff would be reported as not in-repo; resolve against the repository
  // instead. Such a target's export chain is still unwalked on this run, which
  // the call-site `cannot-fire` (unproven receiver, "resolves to in-repo file
  // … whose export chain is not walked here") reports where a query uses it.
  const inRepoFiles = inRepoFileSet(filesByPath, { scoped, projectRoot });
  const unresolvedImports: UnresolvedImport[] = [];
  for (const imp of importFacts) {
    const target = resolveImport(imp.source, imp.file, inRepoFiles, projectRoot, tsconfig);
    if (target.kind === 'in-repo') continue;
    const names = imp.specifiers.map((s) => s.alias ?? s.name);
    // Only DB-looking imports matter: a package specifier is already covered
    // by DB_PACKAGES; a project specifier (relative, or an alias like `@/`)
    // that fails to resolve is the cannot-fire signal.
    if (!supportForFile(imp.file).isPackageSpecifier(imp.source)) {
      unresolvedImports.push({ importer: imp.file, source: imp.source, names });
    }
  }

  return { fileProvenance, fileExports, unresolvedImports };
}

/**
 * The corpus-wide ambient interface-field map (Spec 70 criterion 9, Item 4):
 * the field types of every global interface/type alias. A global script file
 * (no top-level `import` or `export`, per TypeScript's module/script split)
 * declares all of its globally; a module only what its top-level `declare
 * global {}` declares. Declarations of one name merge across files, as
 * TypeScript merges them (a field keeps its first type). `classifyMemberPath`
 * reads this as the cross-file fallback when the file-local `interfaceFields`
 * map lacks the receiver's type name: a Workers handler's `env: Env` resolves
 * `Env` from `worker-configuration.d.ts` (wrangler-generated, no import/export)
 * and from a module's `declare global { interface Env … }` augmentation.
 *
 * A file is a module when its within-file fact says so (any top-level `import`
 * or `export`, `export {}` included) or it appears in the `import-specifiers` or
 * `export-symbols` facts. A module's other declarations are module-scoped and
 * must never leak into the ambient map (that would be a guessed clean, the exact
 * failure this project pins against).
 *
 * @param withinFacts the `within-file-provenance` facts (one per code file)
 * @param importFacts the `import-specifiers` facts (one per import statement)
 * @param exportFacts the `export-symbols` facts (one per exported symbol)
 * @returns name → field-name → type-text, for every global interface/type alias
 */
export function computeAmbientInterfaceFields(
  withinFacts: readonly WithinFileProvenanceFact[],
  importFacts: readonly ImportSpecifiersFact[],
  exportFacts: readonly ExportSymbolFact[],
): Map<string, ReadonlyMap<string, string>> {
  const moduleFiles = new Set<string>();
  for (const imp of importFacts) moduleFiles.add(imp.file);
  for (const ex of exportFacts) moduleFiles.add(ex.file);

  const out = new Map<string, Map<string, string>>();
  for (const fact of withinFacts) {
    const fileScoped = fileScopedProjection(fact);
    if (!fileScoped) continue;
    // A module contributes only what its `declare global {}` declares; a script, every interface.
    const isModule = fileScoped.isModule || moduleFiles.has(fact.file);
    for (const iface of (isModule ? fileScoped.globalInterfaceFields : fileScoped.interfaceFields) ?? []) {
      // Global declarations of one name merge, as TypeScript merges them; a field keeps its first type.
      let fields = out.get(iface.name);
      if (fields === undefined) out.set(iface.name, (fields = new Map()));
      for (const f of iface.fields) if (!fields.has(f.name)) fields.set(f.name, f.typeText);
    }
  }
  return out;
}

// ── Build-side provenance mirror (Spec 70 Item 4, step 3) ────────────────────

/**
 * Resolve an import specifier through the importing file's language: an
 * in-repo file, a vendor declaration, or unresolved when the language resolves
 * its receivers by package instead.
 * @param specifier - The specifier as written.
 * @param importer - The importing file (absolute).
 * @param files - The run's in-repo file set.
 * @param projectRoot - The project root, when known.
 * @param aliases - The project's import aliases, when known.
 * @returns Where the specifier resolves.
 */
function resolveImport(
  specifier: string,
  importer: string,
  files: ReadonlySet<string>,
  projectRoot: string | undefined,
  aliases: ImportAliases | undefined,
): SpecifierResolution {
  const resolve = supportForFile(importer).resolveImport;
  return resolve ? resolve(specifier, importer, files, projectRoot, aliases) : { kind: 'unresolved' };
}
