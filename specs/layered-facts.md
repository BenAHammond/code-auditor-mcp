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
| Dependency graph | `cross-language-entities` (+ `cluster`, `runtimeEntry`, `isModule`), `module-links` | `typescript/entities.ts`, `go/entities.ts` (shared `entityExtraction.ts`), `typescript/modulePackage.ts`, `go/modulePackage.ts`; Lua module links resolved by the `module-links` corpus producer (`lua/luaModules.ts`) | `analyzers/cross-language/DependencyGraphBuilder.ts` (no language names; to move under `core/`) | `phase/rules/dependencyGraph.ts` |
| Function metrics | `file-symbols` (TypeScript, Go, Lua; `lua-functions` retired) | `lua/fileSymbols.ts`; TS/Go still via `phase/fileSymbols.ts` and the adapter | in `phase/rules/solid.ts` (to move to `core/`) | `phase/rules/solid.ts` |
| Symbol documentation | `file-symbols`, `declaration-docs`, `exported-values` | `go/declarationDocs.ts`; `file-symbols` and `exported-values` still read in `phase/` through the adapter (next to move) | `core/documentation.ts` | `phase/rules/documentation.ts` |

Every other family still mixes reading and judging; each moves one at a time,
and each move must leave the six reference corpora and the evaluation repo
with identical findings (any change adjudicated by reading the source).

### Still to move

Done since the list was first written: rules import nothing from
src/languages (enforced by `rules-read-facts:languages`); every Go/Lua-only
reader lives in src/languages/<lang>/ and imports nothing from src/phase;
`function-signals`, `switches`, `module-paths`, `undeclared-packages` are
concept-named facts; method, type, package and wrapper grouping uses a
reader-supplied `scope` instead of `dirname`; the concurrency judgments are
in src/core.

- Multi-language readers still in src/phase (`fileSymbols`, `codeBlocks`,
  `securityCandidates`, `secretCandidates`, `droppedErrors`, shortcuts
  readers, `oracles.ts` node counts): move to src/languages with
  per-language arms.
- The data-access family (`receiverConsumers.ts` package grouping,
  `UniversalDataAccessAnalyzer`), `goPackageBindings` (reader + surface
  helpers), `luaModuleEntities` (needs the entity types in src/facts).
- `DependencyGraphBuilder` and the SOLID/documentation thresholds as pure
  src/core functions.
- Rules that still read the disk (`harness-tampering` bin targets,
  `fixture-special-case` test lookup, `deprecated-call`): move the reads
  into producers, as `undeclared-packages` did.
