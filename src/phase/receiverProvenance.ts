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
 * (`RESOLUTION_IMPLEMENTATIONS[format].classify(extract, …)`), so the result is
 * byte-identical to `computeTsWithinFileProvenance` (the within-file fixed point
 * kept in receiverResolution.ts as the parity reference) by construction. The
 * legacy `resolveCorpusReceivers` path and its
 * `spec70-receiver-provenance-parity.spec.ts` are deleted; the remaining pins
 * are `spec70-ts-within-file-parity.spec.ts`,
 * `spec70-classify-build-provenance-parity.spec.ts`, and
 * `spec70-unresolved-query-parity.spec.ts`.
 */

import { supportForFile } from './languageSupport.js';
import path from 'node:path';
import type { WithinFileProvenanceFact, FileScopedProvenanceProjection, PackageScopedProvenanceProjection, ProvenanceEvidenceFact, TsBindingFact } from '../facts/provenance.js';
import type { ImportSpecifiersFact, ExportSymbolFact } from '../facts/imports.js';
import type { GoPackageBindingFact, GoPackageBinding } from '../facts/packageBindings.js';
import { creditSqlArgumentRoot, type ProvenanceEvidence, type R3Site } from '../languages/provenance/provenance.js';
import { isPackageSpecifier } from '../languages/typescript/moduleSpecifier.js';
import {
  RESOLUTION_IMPLEMENTATIONS,
  identifyHandle,
  type WithinFileProvenanceExtract,
  type PackageScopedProvenanceExtract,
} from '../languages/provenance/handleIdentification.js';
import {
  propagateProvenanceFromExtract,
  detectDbWrapperFunctionsFromExtract,
  type FileScopedProvenanceExtract,
} from '../languages/provenance/tsExpressionDescriptor.js';
import type { RootResolutionEnv, Binding } from '../languages/provenance/receiverRoot.js';
import type { Dialect } from '../facts/sql.js';
import {
  resolveSpecifier,
  inRepoFileSet,
  type FileProvenance,
  type FileExports,
  type UnresolvedImport,
  type TsconfigPathMap,
} from '../languages/receiverResolution.js';
import type { GoBinding } from '../languages/go/goResolution.js';
import { evidenceToFact } from '../languages/provenance/withinFile.js';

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

/** Rehydrate a `TsBindingFact` back to the `Binding` interface. Exported so the
 *  `receiver-activity` rehydrator (receiverConsumers.ts) reads bindings through the
 *  *same* mapping — one rehydration, not two that could drift. The two are
 *  structurally identical (`TsBindingFact` is the §4 projection of `Binding`, whose
 *  `value` is already the serializable `ValueDescriptor`), so the reconstruction is
 *  lossless.
 *
 * @param b the serialized `TsBindingFact` to rehydrate
 * @returns the rehydrated `Binding` interface value */
export function bindingFromFact(b: TsBindingFact): Binding {
  return {
    kind: b.kind,
    ...(b.source !== undefined ? { source: b.source } : {}),
    ...(b.importKind !== undefined ? { importKind: b.importKind } : {}),
    ...(b.importedName !== undefined ? { importedName: b.importedName } : {}),
    ...(b.typeText !== undefined ? { typeText: b.typeText } : {}),
    ...(b.typePath !== undefined ? { typePath: b.typePath } : {}),
    ...(b.value !== undefined ? { value: b.value } : {}),
    ...(b.returnTypeText !== undefined ? { returnTypeText: b.returnTypeText } : {}),
    ...(b.scope !== undefined ? { scope: b.scope } : {}),
  };
}

/** Rehydrate a `GoPackageBindingDetail` back to the `GoBinding` interface the Go
 *  classifier reads. The two are structurally identical (the detail is the §4
 *  serializable projection of the interface; `GoPackageValueDescriptor` mirrors
 *  `GoValueDescriptor` byte-for-byte), so the cast is lossless. */
function goBindingFromFact(b: GoPackageBinding['binding']): GoBinding {
  return b as unknown as GoBinding;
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
 * @param goPackageFacts The per-file package-scope binding facts.
 * @returns Package directory → its merged name → binding table.
 */
export function goPackageBindingsByDir(
  goPackageFacts: readonly GoPackageBindingFact[],
): Map<string, ReadonlyMap<string, GoBinding>> {
  const byDir = new Map<string, Map<string, GoBinding>>();
  for (const f of goPackageFacts) {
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
    if (provenance.has(ex.name)) out.add(ex.name);
  }
  return out;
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
 * @param goPackageFacts the `go-package-bindings` facts (one per Go file)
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
  goPackageFacts: readonly GoPackageBindingFact[],
  resolution: { projectRoot?: string; tsconfig?: TsconfigPathMap; scoped?: boolean; declaredTypePackages?: ReadonlySet<string> } = {},
): { fileProvenance: FileProvenance; fileExports: FileExports; unresolvedImports: UnresolvedImport[] } {
  const { projectRoot, tsconfig, scoped, declaredTypePackages } = resolution;
  // A wrapper's handle sink may prove its receiver by declared type.
  const typeEnv = declaredTypePackages ? { declaredTypePackages } : undefined;
  const filesByPath = new Set(withinFacts.map((f) => f.file));
  const goBindings = goPackageBindingsByDir(goPackageFacts);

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
      RESOLUTION_IMPLEMENTATIONS[fact.format].classify(extract, new Map(), goBindings.get(path.dirname(fact.file)), typeEnv),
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
        const target = resolveSpecifier(imp.source, file, filesByPath, projectRoot, tsconfig);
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
            const exported = fileProvenance.get(target.path)?.get(exportKey);
            if (!extraSeeds.has(localName)) extraSeeds.set(localName, moduleEvidence(localName, imp.source, exported));
          }
        }
      }
      if (extraSeeds.size === 0) continue;

      const prev = fileProvenance.get(file)!;
      const extract = rehydrateWithinFileProvenance(fact);
      const next = RESOLUTION_IMPLEMENTATIONS[fact.format].classify(extract, extraSeeds, goBindings.get(path.dirname(file)), typeEnv);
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
    const target = resolveSpecifier(imp.source, imp.file, inRepoFiles, projectRoot, tsconfig);
    if (target.kind === 'in-repo') continue;
    const names = imp.specifiers.map((s) => s.alias ?? s.name);
    // Only DB-looking imports matter: a package specifier is already covered
    // by DB_PACKAGES; a project specifier (relative, or an alias like `@/`)
    // that fails to resolve is the cannot-fire signal.
    if (!isPackageSpecifier(imp.source)) {
      unresolvedImports.push({ importer: imp.file, source: imp.source, names });
    }
  }

  return { fileProvenance, fileExports, unresolvedImports };
}

/**
 * The corpus-wide ambient interface-field map (Spec 70 criterion 9, Item 4) —
 * interface/type-alias field types declared in a *global script* file (one with
 * no top-level `import` and no top-level `export`, per TypeScript's module/script
 * split), aggregated first-wins across the corpus. `classifyMemberPath` reads
 * this as the cross-file fallback when the file-local `interfaceFields` map lacks
 * the receiver's type name: a Workers handler's `env: Env` resolves `Env` from
 * `worker-configuration.d.ts` (wrangler-generated, no import/export) even though
 * the handler file itself never declares `interface Env`.
 *
 * The `import-specifiers`/`export-symbols` facts are the two halves of the
 * script/module discriminant: a file that appears in *either* is a module, whose
 * declarations are module-scoped and must never leak into the ambient map (that
 * would be a guessed clean, the exact failure this project pins against). Only a
 * file in *neither* is a global script, and only its `interfaceFields` contribute.
 *
 * @param withinFacts the `within-file-provenance` facts (one per code file)
 * @param importFacts the `import-specifiers` facts (one per import statement)
 * @param exportFacts the `export-symbols` facts (one per exported symbol)
 * @returns name → field-name → type-text, for every interface/type alias declared
 *   in a global script file
 */
export function computeAmbientInterfaceFields(
  withinFacts: readonly WithinFileProvenanceFact[],
  importFacts: readonly ImportSpecifiersFact[],
  exportFacts: readonly ExportSymbolFact[],
): Map<string, ReadonlyMap<string, string>> {
  const moduleFiles = new Set<string>();
  for (const imp of importFacts) moduleFiles.add(imp.file);
  for (const ex of exportFacts) moduleFiles.add(ex.file);

  const out = new Map<string, ReadonlyMap<string, string>>();
  for (const fact of withinFacts) {
    const fileScoped = fileScopedProjection(fact);
    if (!fileScoped || moduleFiles.has(fact.file)) continue;
    for (const iface of fileScoped.interfaceFields) {
      if (out.has(iface.name)) continue; // first-wins across the corpus
      out.set(iface.name, new Map(iface.fields.map((f) => [f.name, f.typeText])));
    }
  }
  return out;
}

// ── Build-side provenance mirror (Spec 70 Item 4, step 3) ────────────────────

/**
 * Re-derive `buildProvenanceContext`'s `dbProvenanced` — the seeded map the four
 * receiver consumers actually read — from the within-file extract + the cross-file
 * seed + the receiver-activity fact, with no AST. This is the *build-side* mirror,
 * distinct from `classifyTsWithinFileProvenance` (the classify side): the build
 * side runs R3 (sql-argument) and stops at *function* wrappers (no classes, no
 * returning functions), while the classify side scans classes and returning
 * functions and skips R3. `propagateProvenanceFromExtract` +
 * `detectDbWrapperFunctionsFromExtract` mirror steps 2 and 4; `applyR3FromSites`
 * mirrors step 3.
 *
 * @param extract the file's rehydrated within-file extract (seeds + propagation
 *   rules + function wrappers)
 * @param seedProvenance the file's cross-file provenanced names (from the
 *   `receiver-provenance` fixed point's `files[file].provenance`)
 * @param bindings the file's rehydrated binding environment
 * @param r3Sites the file's R3 sites (from the `receiver-activity` fact)
 * @param sqlDialect the corpus's named dialect, or null to parse under the default
 * @param declaredTypePackages the project's declared dependency packages, so an
 *   import from a declared non-DB package is not seeded as a handle by its SQL argument
 * @returns the file's DB-provenanced name map after the within-file fixed point
 */
export function classifyBuildProvenance(
  extract: FileScopedProvenanceExtract,
  seedProvenance: ReadonlyMap<string, ProvenanceEvidence>,
  bindings: ReadonlyMap<string, Binding>,
  r3Sites: readonly R3Site[],
  sqlDialect: Dialect | null,
  declaredTypePackages: ReadonlySet<string> | undefined,
): Map<string, ProvenanceEvidence> {
  // 1 + 1a. Within-file seeds ∪ cross-file seed.
  let prov = new Map(extract.seeds);
  for (const [name, evidence] of seedProvenance) {
    if (!prov.has(name)) prov.set(name, evidence);
  }

  // 2. Propagate through assignments (mirror of `propagateProvenance`).
  prov = propagateProvenanceFromExtract(extract, prov);

  // 3. R3 — runs even without a named dialect: `identifyHandle` parses the
  //    literal under DEFAULT_SQL_DIALECT when the dialect is null (Spec 70 R2).
  prov = applyR3FromSites(r3Sites, bindings, prov, sqlDialect, extract.interfaceFields, declaredTypePackages);

  // 4. Function wrappers only (mirror of `detectDbWrappers` without classes).
  prov = detectDbWrapperFunctionsFromExtract(extract, prov);

  return prov;
}

/**
 * Corpus-side mirror of `applySqlArgumentInference` (R3): fold `identifyHandle`
 * over the serialized R3 sites with the seeded provenance + rehydrated bindings.
 * The `adapter`/`sourceCode` fields of the `RootResolutionEnv` are never read by
 * `classifyRootIdentifier` (it reads only `provenance` + `bindings` + optional
 * `resolveImport`, and `typescriptResolution.resolveRoot` passes no `resolveImport`),
 * so the mirror leaves them unset via a cast — the classification is byte-identical
 * to the build-side step that had the live adapter. Site order is the walk pre-order,
 * preserved by `extractR3Sites`, so each verdict reads the same progressively-grown
 * map the build-side walk did.
 */
function applyR3FromSites(
  r3Sites: readonly R3Site[],
  bindings: ReadonlyMap<string, Binding>,
  dbProvenanced: Map<string, ProvenanceEvidence>,
  sqlDialect: Dialect | null,
  interfaceFields: ReadonlyMap<string, ReadonlyMap<string, string>> | undefined,
  declaredTypePackages: ReadonlySet<string> | undefined,
): Map<string, ProvenanceEvidence> {
  const env = { provenance: dbProvenanced, bindings, interfaceFields, declaredTypePackages, adapter: undefined, sourceCode: '' } as unknown as RootResolutionEnv;

  for (const site of r3Sites) {
    const verdict = identifyHandle(
      {
        format: 'typescript',
        root: site.root,
        receiver: site.receiver,
        method: site.method,
        sqlArgument: site.sqlArgument,
        thisField: site.thisField,
        thisHeritage: site.thisHeritage,
      },
      {
        imports: new Map(),
        typeAnnotations: new Map(),
        bindings: new Map(),
        withinFileProvenance: new Map(),
        sqlDialect,
        resolution: { dialect: 'ts', env },
      },
    );

    if (verdict.kind === 'handle') creditSqlArgumentRoot(dbProvenanced, site.root, site.receiver, site.thisField);
  }

  return dbProvenanced;
}
