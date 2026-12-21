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
   core function.

Fact names are concepts (`wire-schemas`), never languages.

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

Every other family still mixes reading and judging; each moves one at a time,
and each move must leave the six reference corpora and the evaluation repo
with identical findings (any change adjudicated by reading the source).
