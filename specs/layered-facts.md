# Layered facts: language readers, plain facts, a language-neutral core

The audit separates reading source (per language) from judging it (once, for
every language). The goal is that adding a language means writing readers,
never touching a rule, and that the judging half can later move to a native
(Rust) core unchanged.

## Layers

| Layer | Where | May import | Holds |
|---|---|---|---|
| Facts | `src/facts/` | nothing outside `src/facts/` | Plain, serializable fact types: strings, numbers, booleans, arrays, records. No classes, functions or syntax nodes. Each interface maps to one Rust struct. |
| Readers | `src/languages/<lang>/` | `src/facts/`, the language's parser | One reader per (fact family, language): syntax tree in, facts out. Every language-specific rule (json tags, nilability, primitive spellings) lives here. |
| Core | `src/core/` | `src/facts/` only | Pure functions, facts in, findings out. No language names, no syntax, no I/O. The part a native core replaces one-for-one. |
| Orchestration | `src/phase/` | everything | The producer registry (`PRODUCERS[fact][format]` → reader), parsing, the runner, and rule bindings (`src/phase/rules/*.ts`: rule metadata + severity around a core function). |

The boundaries are enforced by `.codeauditor.json` (`core-reads-facts-only:*`,
`facts-are-plain-data:*`), so `code-audit changed` blocks a regression at edit
time.

## The mechanism

1. A fact family is declared once: its type in `src/facts/`, its key in
   `FactShapes` and `SupplyingFormats` (`src/phase/types.ts`).
2. Each language supplying it registers a reader in `PRODUCERS`
   (`src/phase/producers.ts`). A format with no reader is absent from
   `SupplyingFormats`, so a rule needing the fact reports `notRun` for it,
   never an empty result.
3. A rule binding declares the facts it reads (`declareNeeds`) and calls the
   core function. A shared fact reaches a rule only from the languages whose
   arm reads it (`formatsReading`), so "Go types are judged from
   `declaration-docs`, not `file-symbols`" is a declaration, never an
   `endsWith('.go')` in a rule body.
4. Where languages differ in convention, the reader says so in the fact, and
   the core reads that field: a header documents a `file` or a `package`
   (`unitKind`) and is or is not `expectedByDefault`; a doc comment
   `opensWithName` or has no such convention; a declaration's `noun`
   (`type`, `const`) is the language's word for it. A language-specific
   predicate the reader needs from the adapter is an optional adapter method
   (`isExportedName`, `methodScopeOf`), not a test on the language's name.
5. Remedy wording that differs by language (`os.Getenv` vs `process.env`,
   SA1019 vs `no-deprecated`) is data: each language's `LanguageIdioms` in
   `src/languages/idioms.ts`, looked up by `idiomFor(file, idiom)`. A
   language missing an idiom a rule reaches fails loudly.

Fact names are concepts (`wire-schemas`, `declaration-docs`), never languages.

## Rust path

Facts already cross a serialization boundary (worker fragments are
`Serializable` by type). A native core takes the assembled facts as JSON (or
a binary encoding of the same structs) and returns findings; a rule binding
swaps its core call for the native one. Readers can move later and
independently (tree-sitter has native Rust bindings).

## Migration status

| Family | Fact | Readers | Core | Rule binding |
|---|---|---|---|---|
| API contracts | `wire-schemas` | `typescript/wireSchemas.ts`, `go/wireSchemas.ts` | `core/wireContract.ts` | `phase/rules/schemaValidator.ts` |
| File/package documentation | `file-header` | `typescript/fileHeader.ts`, `go/fileHeader.ts` (shared `leadingComment.ts`) | `core/fileDocumentation.ts` | `phase/rules/fileDocumentation.ts` |
| Dependency graph | `cross-language-entities` (+ `cluster`, `runtimeEntry`, `isModule`), `module-links` | `typescript/entities.ts`, `go/entities.ts` (shared `entityExtraction.ts`), `typescript/modulePackage.ts`, `go/modulePackage.ts`; Lua module links resolved by the `module-links` corpus producer (`lua/luaModules.ts`) | `core/dependencyGraphBuilder.ts` (no language names) | `phase/rules/dependencyGraph.ts` |
| Function metrics | `file-symbols` (TypeScript, Go, Lua; `lua-functions` retired) | `lua/fileSymbols.ts`; TS/Go `readers/fileSymbols.ts` (through the adapter) | `core/functionMetrics.ts` (function-likes, oversize, methods declared apart, error-chain walk; built-in error types from the idioms) | `phase/rules/solid.ts` |
| Symbol documentation | `file-symbols`, `declaration-docs`, `exported-values` | `go/declarationDocs.ts`, `readers/fileSymbols.ts`, `readers/exportedValues.ts` (with the shared `lineCommentAbove.ts`); per-language instruction wording and interface-documented methods are idioms | `core/documentation.ts` | `phase/rules/documentation.ts` |

The table lists the families that were rebuilt around a new shared fact. Every
other family was moved as it stood (its reader into the language layer, its
judgment into `core/` or the rule), as listed under "Moves (complete)" below.
Each move left the six reference corpora and the evaluation repo with
identical findings, any change adjudicated by reading the source.

### Moves (complete)

Nothing is left to move. The invariant `phase-picks-languages-through-registries`
keeps it that way: a src/phase file reaches a language's folder only through
the two registries.
- The phase reaches a language only through two registries:
  `languageSupport.ts` (an implementation per language, behind the interfaces
  in `src/languages/languageSupportTypes.ts`: call resolution, deprecation
  notes, dependency judgement) and `producers.ts` (a reader per fact kind and
  format). Each language's implementations live in `src/languages/<language>/`
  (`callResolution.ts`, `deprecationNotes.ts`, `dependencyJudge.ts`,
  `receiverModel.ts`, and the TypeScript-only `floatingPromises.ts`,
  `importedGuards.ts`). Receiver resolution's interface and the provenance
  rehydration both models share are in `src/languages/provenance/receiverModel.ts`;
  the registry picks a model by the language policy's `receiverModel`.
- Smaller per-language answers are `LanguageSupport` members the phase calls
  without naming a language: `isPackageSpecifier`, `fillPackageConstants`,
  `guardSurface` (built per language by `importedGuardSurface`). Module roots
  (`ModuleRoot`, src/facts/graph.ts) replace the Go-typed reachability option.
- Cross-file joins a rule needs are corpus facts resolved through the
  caller's language (`callResolverFor`), never resolved inside a rule
  (`loop-queries`, `cross-file-html`).
- Rules import nothing from src/languages (`rules-read-facts:languages`).
- Rules touch no disk, directly or through a resolver. Corpus producers
  read manifests, declaring modules, same-stem tests and out-of-scope
  exports (`cli-entries`, `deprecated-calls`, `fixture-matches`,
  `async-floating-calls`, `ts-guard-settled-sql`, `undeclared-packages`).
  Edited files come through the context's `readAfter`. Enforced by
  `rules-touch-no-disk:*` (fs imports) and `rules-touch-no-disk:resolvers`.
- Every Go/Lua-only reader lives in src/languages/<lang>/. The
  multi-language readers (symbols, literals, code blocks, function index,
  imports/exports, security and secret candidates, shortcut readers,
  imported calls, special cases) live in src/languages/readers/. None
  imports src/phase. Their fact types are in src/facts/.
- Facts are named by concept (`function-signals`, `switches`,
  `module-paths`, `undeclared-packages`). Grouping uses a reader-supplied
  `scope` instead of `dirname`. Receiver resolution is a ReceiverModel
  strategy per language.
- The concurrency judgments and the dependency-graph builder are in
  src/core.

- The readers that depended on analyzer internals moved, each after its
  analyzer-side helper was extracted into the language layer: SQL sites and
  dynamic SQL, table references (schema), database calls and loop queries
  (data access; the analyzer keeps 844 of 4,062 lines), package bindings,
  within-file provenance, receiver activity, export symbols, import form,
  exported values, React components, and CSS/markup/CSS-in-JS styles. ORM
  adapters, CSS-AST extraction and Tailwind expansion are in the language
  layer too.
- Where a reader needs project data from disk (vendor surfaces, Tailwind
  theme tokens, framework exports), the phase resolves it and passes it in;
  the reader stays free of disk.
- Pure value logic used by both readers and rules is in src/core:
  `cssValues.ts` (CSS value normalization), `orgFilterTiers.ts`,
  `toolTables.ts` (the tool-owned-table label).
- The SQL injection verdict is decided in `core/querySecurity.ts` from the
  evidence the data-access reader emits (`QuerySqlEvidence`: binding chain or
  wrapper, parameterizing tag, unproven value parts, settling names). The
  corpus consumer and the legacy analyzer call the same function.
- Package imports: each language reads its own (`typescript/packageImports.ts`,
  `go/packageImports.ts`, dispatched by `readers/packageImports.ts`); the
  phase's `DependencyJudge` resolves them against manifests and installed
  packages. `tsImportedGuards` was already only a resolver over the
  `export-symbols` facts (it parses an out-of-run file through the same reader).
- Rules reach no language or disk code indirectly either: the error-handling
  shape is a function-index fact field; Lua's cross-file duplicate grouping is
  a per-language policy (`languages/policies.ts`); program entries are a
  neutral `programEntry` fact field; the package surface, schema-name,
  identifier, convention-signal and component-tree helpers live in src/core;
  the styles rule gets its Tailwind resolver from the context
  (`ctx.tailwindClasses`, bound by the phase). `rules-read-facts:indirect`
  bans rules from the modules that parse, read disk or reach languages. Pure
  per-language data tables (idioms, policies) are the one sanctioned route.
- No re-export shims: every import names the module that defines the symbol,
  so the import-boundary invariants see the real dependency.

One central registry (`src/phase/languageSupport.ts`): every cross-file step
that differs by language asks `supportFor(language)` / `supportForFile(file)`
for a small per-concern interface: module resolution, call resolution,
deprecation notes, dependency judging, method reachability, test-file
reading, module paths. Per-file readers are format-keyed in the producer
table, and multi-language readers dispatch through a table of per-language
readers (package imports, test environment). Adding a language means
registering its readers and its `LanguageSupport` entry; no rule or phase step
changes.

- Receiver models own every per-language receiver step: `ReceiverModel` has
  `fold`, `passesDbContext` and `verdict` (package-scoped vs file-scoped). Which
  model a language uses is its registry entry's `receiverModel`;
  `receiverModelFor` looks it up there, with no table keyed by format. The provenance
  union is opened only in `receiverProvenance.ts` (`rehydrateWithinFileProvenance`,
  `fileScopedProjection`), by payload, as a Rust `match` would.

- Completeness oracles: the raw-syntax counts (the expected half of each
  oracle) are in `src/languages/syntaxCounts.ts` over `ReaderFile`;
  `phase/oracles.ts` keeps only the oracle plumbing and the fact measures.
  Each count is attached to its format's producer, so none checks a language.
- Go's file predicates (`isGoSourceFile`, `isGoTestFile`) are in
  `languages/go/goFiles.ts`; the phase's Go strategies ask there. The call
  resolvers are handed only their own languages' functions by the registry's
  caller, so no resolver filters by language.

- Receiver provenance facts are keyed by binding scope, not language:
  `{ fileScoped } | { packageScoped }` (types `FileScopedProvenanceProjection`
  / `PackageScopedProvenanceProjection`, extract kinds `file-scoped` /
  `package-scoped`). These are the two receiver models a language picks in its
  registry entry (`receiverModel`), so a new language reuses a variant by
  choosing its model. The variants differ in shape because the resolutions
  differ (per-file bindings vs bindings shared across a package); the union is
  the typed form of that and ports to a Rust enum.

- Binding scope (files that share bindings: Go's package directory) is a
  `LanguageSupport` concern (`bindingScope`), so the receiver consumers and the
  package-binding index ask the registry rather than testing `.go` and taking
  `dirname` themselves.

- One extension table: `phase/formats.ts` (`formatFor`). The registry's
  `supportForFile` is a lookup on it, so a file's language is decided once.

Rust-port readiness is checked, not asserted. The project's own invariants
(`.codeauditor.json`, gated by `code-audit changed`) enforce:
- `core-reads-facts-only:*`: src/core imports nothing from languages, the
  phase, analyzers, the pipeline or utils.
- `core-does-no-io:*`: src/core imports no `fs`, `fs/promises`,
  `child_process`, `net`, `os` or `worker_threads` (either spelling).
- `facts-are-plain-data:*` and `facts-are-types-only:*`: src/facts imports
  no logic layer and declares no function, class or runtime value.
- `rules-read-facts:*` and `rules-touch-no-disk:*`: rules see facts and the
  context only.
Each pattern was checked by adding a violation and seeing the gate block it.

Portability is also checked by compilation: `tsconfig.core.json` compiles
src/core and src/facts alone, in strict mode, with only the ES2022 library and
no Node or DOM types (`types: []`). Any runtime dependency (a Node module such
as `path`, or a global such as `process`, `Buffer` or `require`) fails it.
`verify:types`, and so `verify:close`, runs it. It found one: conventionSignals
grouped by `path.dirname`, now the pure `core/paths.ts` `parentDirectory`
(checked equal to POSIX dirname in `paths.spec.ts`).

Removed: `analyzers/universal/UniversalSOLIDAnalyzer.ts`, which the audit no
longer ran. Its config default moved to `config/solidConfig.ts` and
`SizeSample` to `facts/sizeSamples.ts`. Its specs now run the phase SOLID rules
through `__tests__/helpers/solidFindings.ts`.

Rust porting order: src/facts (plain types) → src/core (pure functions over
facts, no I/O) → rule analyze() bodies (pure over their context). Readers and
the phase stay in TypeScript behind the fact boundary.
