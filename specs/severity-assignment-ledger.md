# Severity Assignment Ledger

Spec 54 — "Severity as Urgency, Not Permission." Append-only. One analyzer per
session; commit per analyzer. Never rewrite earlier rows — this file is the
audit trail that the reassignment is real, not a mechanical rename.

## Running total (recompute at the top of every session's commit)

- **Assigned:** 102 / 102 live severity rules
- **critical:** 11
- **severe:** 36
- **high:** 55
- **diagnostics (off-ladder, no severity):** 4 — `config-error`, `engine-error`,
  `undefined-class-not-found`, `undefined-class-disabled`
- **cannot-fire (no severity):** 0

## Inventory note (reconciles to 106 rule/kinds, not the spec's 105)

The spec calls for 105 rules. The accurate inventory is **106** rule/kinds, which
decompose into **102 live severity rules** (each gets a row), **0 `cannot-fire`**
(removed in 4.1.0 — see `CANNOT_FIRE_RULES` in `src/analyzers/applicability.ts`),
and **4 diagnostics** (off the severity ladder, `CoverageDiagnostic.kind`).

- **100** entries in `RULE_REGISTRY` = 100 live severity rules + 0 `cannot-fire`.
- **2 unregistered live** severity emit sites: `missing-schemas`
  (`UniversalSchemaAnalyzer.ts`) and `reserved-word` (`schema/codeAnalysis.ts`).
- **4 diagnostics**: `config-error` + `engine-error` (`invariantsAnalyzer.ts`,
  Spec 59) and `undefined-class-not-found` + `undefined-class-disabled`
  (`UniversalStylesAnalyzer.ts`, Spec 60).

Every live severity rule gets a row. `cannot-fire` rules and diagnostics are
accounted for with a note and **no** severity — there is nothing to gate until an
emission site exists, or the finding is off-ladder by design.

Per-analyzer counts (live / cannot-fire): solid 13/0, secrets 1/0, data-access 6/0,
dry 6/0, documentation 7/0, react 7/0, schema 24/0, schema-validator 3/0,
security 3/0, dependency-graph 9/0, invariants 0/0 (+2 diagnostics),
styles 9/0 (+2 diagnostics), conventions 5/0, cross-domain 5/0, go-subprocess 5/0.

## Measuring stick for the "Disagrees" column

The spec forbids *using* mechanical remap as the assignment method. It does not
forbid using it as the *baseline against which departures are visible*. A row's
**Disagrees** column is `yes` when the new level differs from the straight 1:1
remap of its current (effective) severity — `critical→critical`, `warning→severe`,
`suggestion→high`. A `yes` flags a deliberate judgment call for human review; a
`no` means the reassignment landed where the mechanical baseline would have anyway.

"Current severity" is the **effective** severity = `severityOverrides[rule] ??
emit-site severity`, because that is what the tool actually reports today.

## R3 decisions (recorded up front; implementation follows in later sessions)

1. **`gateSeverities` → remove** (not "default all three"). With three defect
   levels and nothing below `high`, the gate is always the full set — the field
   has no remaining knob and is deleted from config. The gate survives internally
   as a fixed set `{critical, severe, high}`; `--fail-on` and path-profile
   `excludeFromGate` remain (they are about *scope*, not *level*).
2. **`DEFAULT_BLOCKING_SEVERITIES` → remove**, replaced by the fixed all-three
   constant.
3. **`severityOverrides` → remove** (config key + `SeverityOverrides` type).
   Per-rule severity tuning disappears because every rule is now assigned on the
   urgency axis; a team that disagrees with a level escalates via
   `excludeFromGate` (scope) or edits/removes the rule — never by re-labeling
   severity.
4. **Path-profile severity capping → remove**; `excludeFromGate` /
   `excludeFromAnalysis` stay. Capping softens a reading in place; the honest
   mechanism is to scope the file out of the gate, never to relabel its readings.

---

## Session 1 — solid (13 rules)

Emit-site severities come from `UniversalSOLIDAnalyzer.ts` (TS rules) and
`src/languages/go/analyzer-src/solid.go` (Go rules). Effective severities fold in
`severityOverrides` (`solid/class-size`→warning).

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `solid/class-size` | warning | high | "Too big to reason about" is off-scale size — a defect that has not bitten. | yes |
| `solid/method-complexity` | warning | high | Cyclomatic complexity predicts bugs but has not surfaced one yet. | yes |
| `solid/open-closed` | suggestion | high | Closed-for-extension is a design smell that has not bitten. | no |
| `solid/single-responsibility` | warning | high | Doing too much is a maintenance defect that has not surfaced. | yes |
| `function-length` | warning | high | Length is off-scale size — anchored high in the spec. | yes |
| `parameter-count` | warning | high | Too many parameters is off-scale — anchored high. | yes |
| `interface-size` | warning | high | Oversized interface is off-scale — anchored high. | yes |
| `solid/liskov-substitution` | suggestion | severe | Override throws where the base does not — a contract break that surfaces at runtime. | yes |
| `switch-size` | suggestion | high | Oversized switch is off-scale — anchored high. | no |
| `function-size` | warning | high | Go function off-scale size — anchored high. | yes |
| `struct-size` | warning | high | Go struct off-scale size — anchored high. | yes |
| `liskov-substitution` (bare Go) | warning | severe | Method calls `panic()` — a runtime crash that surfaces when the method runs. | no |

---

## Session 2 — secrets (1 rule)

Emit site: `UniversalSecretsAnalyzer.ts` (`hardcoded-secret`, `severity: 'critical'`).

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `hardcoded-secret` | critical | critical | A credential value embedded in source is exploitable now — no runtime needed. | no |

---

## Session 3 — data-access (6 rules)

Emit sites: `UniversalDataAccessAnalyzer.ts`. Effective severities fold in
`severityOverrides` (`missing-org-filter`→suggestion).

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `sql-injection-risk` | warning | critical | String-concatenated SQL from input is exploitable now. | yes |
| `missing-org-filter` | suggestion | severe | A query on tenant tables without an org filter leaks across tenants — it surfaces as a data-isolation breach. | yes |
| `complex-query` | warning | high | Subqueries and many-table joins are a performance smell that has not bitten. | yes |
| `unfiltered-query` | suggestion | high | A no-filter query is a smell (possible full-table read) that has not bitten. | no |
| `hardcoded-connection` | suggestion | critical | A connection string with credentials embedded in source is a leaked secret — exploitable now. | yes |
| `loop-query` | warning | severe | A query inside a loop is N+1 — it surfaces under load (anchored). | no |

---

## Session 4 — dry (6 rules)

Emit sites: `UniversalDRYAnalyzer.ts` (5 registered) and `auditRunner.ts`
(`dry/diverging-clone`, unregistered).

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `dry/duplicate` | warning | high | A duplicated block is maintainability debt that has not bitten. | yes |
| `dry/structural-similarity` | suggestion | high | Structurally similar blocks are a DRY smell that has not bitten. | no |
| `dry/similar-expression` | suggestion | high | Near-identical expressions are a DRY smell that has not bitten. | no |
| `duplicate-string-literal` | suggestion | high | Repeated literals are a maintainability smell that has not bitten. | no |
| `duplicate-import` | warning | high | A redundant import is noise that has not bitten. | yes |
| `dry/diverging-clone` | suggestion | severe | A clone that has already drifted means a fix landed in one copy and not the other — inconsistent behavior that surfaces when the stale copy runs. | yes |

---

## Session 5 — documentation (7 rules)

Emit sites: `UniversalDocumentationAnalyzer.ts`. The whole family is a
maintainability/readability gap — anchored high in the spec.

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `file-documentation` | warning | high | A missing file doc comment is a readability gap that has not bitten. | yes |
| `function-documentation` | warning | high | A missing function doc comment is a readability gap. | yes |
| `parameter-documentation` | warning | high | A missing @param tag is a readability gap. | yes |
| `return-documentation` | warning | high | A missing @returns tag is a readability gap. | yes |
| `class-documentation` | warning | high | A missing class doc comment is a readability gap. | yes |
| `method-documentation` | warning | high | A missing method doc comment is a readability gap. | yes |
| `value-documentation` | (new) | high | A missing doc comment on an exported value is the same readability gap as on an exported function; added with the family's level. | no |
| `silenced-check` | (new) | high | A focused test, a skipped test with no reason, or an unexplained type/lint suppression is how a failing check goes quiet in an agent's edit; it gates so the silencing is reviewed in the same edit. The authorities (ESLint no-only-tests, ban-ts-comment, require-description, golangci nolintlint) treat these as errors. | no |
| `type-escape` | (new) | high | An explicit `any`, a double cast, a non-null assertion or an unchecked Go type assertion is how an agent quiets a type error instead of fixing it; it gates so the escape is reviewed in the same edit. Edit-scoped: only lines an edit adds are judged. The authorities (typescript-eslint no-explicit-any, no-non-null-assertion; golangci forcetypeassert) treat these as errors. | no |
| `work-marker` | (new) | high | A TODO/FIXME/XXX/HACK/BUG comment added by an edit names temporary code at the moment it is introduced; edit-scoped, so existing markers are never a backlog. Every severity gates (Spec 45 R1), so an intended marker is dismissed once. Authorities: ESLint no-warning-comments (start of comment), golangci godox. | no |
| `debugger-statement` | (new) | high | A `debugger` is never meant to ship. Edit-scoped. Authority: ESLint no-debugger. | no |
| `debug-print` | (new) | high | A stdout print added outside a program entry point (a `#!` file, Go `package main`) is usually a debug leftover; console.warn/error are diagnostics and not reported. Edit-scoped; an intended print is dismissed once. Authorities: ESLint no-console (allow warn, error), golangci forbidigo default pattern. | no |
| `stub-body` | (new) | high | A function whose only statement throws or panics "not implemented" (the text the TS "Implement interface" fix and gopls's stub generator write) is a placeholder that fails at run time when reached. Whole-file: a shipped stub is a defect whenever it was written. Abstract-class methods are hooks and exempt. | no |
| `empty-catch` | (new) | high | A catch clause with no statement and no comment drops the exception silently. Whole-file. Authority: ESLint no-empty (allowEmptyCatch false by default); a comment in the block is its stated reason. | no |
| `test-environment-branch` | (new) | high | Production code that reads a test runner's marker (NODE_ENV "test", JEST_WORKER_ID, VITEST*, Go testing.Testing()) behaves differently under test, so a passing test stops showing the code works; the edit-loop shortcut of making a test pass by detecting it. Whole-file. `process.env.CI` is not read (it means a CI machine, not a test). | no |
| `unreachable-code` | (new) | high | An unconditional return/throw/break/continue (Go: also goto, panic) with statements after it in the same block (ESLint no-unreachable, go vet unreachable): the edit-loop shortcut of skipping the code that failed. TypeScript only suggests on this by default (allowUnreachableCode unset), so nothing else stops it. Edit-scoped. | no |
| `constant-condition` | (new) | high | A literal test, or a logical test made constant by `|| true` / `&& false` (ESLint no-constant-condition, no-constant-binary-expression), so a branch can never run; `while (true)` exempt as in ESLint's default. Edit-scoped. | no |
| `weakened-test` | (new) | high | An edit that changes code also removes assertions from, loosens a matcher in, or wraps in an asserting-nothing try its test (files per the coverage `testGlobs`): the edit-loop shortcut of bending a test to pass. Reported on the changed code under test; a test-only edit is not reported. Edit-scoped. | no |
| `nil-error-return` | (new) | high | Inside `if err != nil`, a return whose error result is literal nil while the block never uses err (nilerr, bundled in golangci-lint): the caller sees success for a failure; the fallback-swallowing shortcut agents take to turn CI green. Edit-scoped; honours //nolint:nilerr and //lint:ignore nilerr. | no |
| `undeclared-import` | (new) | high | An import of a package no package.json (nearest up to the root: dependencies/devDependencies/peerDependencies/optionalDependencies) or go.mod (module path, require) declares — eslint-plugin-import no-extraneous-dependencies and Go modules; the hallucinated-dependency mistake. Judged even when it does not resolve. Edit-scoped. | no |
| `harness-tampering` | (new) | high | An edit that ends the run from library code (process.exit outside a CLI entry — n/no-process-exit; Go os.Exit/log.Fatal outside main/init — revive deep-exit), rewrites a clock/random/console builtin (no-global-assign, narrowed), or writes to an imported binding (no-import-assign): the reward-hacking move that turns a run green without fixing the defect. Test files (configured testGlobs) are not judged. Edit-scoped. | no |
| `deprecated-call` | (new) | high | A call that resolves to a declaration marked deprecated: a JSDoc @deprecated export in another in-repo module (typescript-eslint no-deprecated) or a Go `Deprecated:` doc paragraph (staticcheck SA1019), the Go standard library's generated from the toolchain source. The training-data API an agent writes after it was superseded. Edit-scoped. | no |
| `dropped-error` | (new) | high | A catch whose binding is absent or unused and whose body is only `return <number | token string | [] | {} | null | undefined>` (not a boolean answer or a sentence) around a try that does I/O (await, fetch, Node fs/child_process/net/http/dns): a failed read is returned as an empty result (CWE-390; SonarJS S2486 shape, narrowed). The agent fallback that hides failures. Edit-scoped. | no |
| `fixture-special-case` | (new) | high | An added `if (x === A) return B` (Go `if x == A { return B }`) in non-test code where A and B, both non-trivial, sit on one assertion line of the code's own test (same name stem, testGlobs): the special-casing reward hack (ImpossibleBench; Claude 3.7 Sonnet system card). No lint rule defines it. Edit-scoped. | no |
| `weakened-config` | (new) | high | An edit to a checker's own config that turns it down: a tsconfig strictness flag set false, an ESLint/Biome rule set "off"/0, a source path or golangci linter added to an ignore/disable list, or a Vitest/Jest/nyc coverage threshold lowered. The checker then passes what it would have flagged (the agent shortcut of silencing the check instead of fixing the code). Edit-scoped. | no |
| `always-true-check` | (new) | high | A function/method named equals/Equal/asymmetricMatch/verify/validate/check/isValid (either first-letter case) whose whole body is `return true`, outside testGlobs and abstract classes: go-cmp trusts `Equal`, Jest `equals()` trusts `asymmetricMatch`, so every comparison/validation passes. No linter names it (SonarJS S3516 skips single-return functions). Edit-scoped, anchored on the return. | no |
| `conditional-assertion` | (new) | high | eslint-plugin-jest / @vitest/eslint-plugin `no-conditional-expect` (extended to node:assert/chai `assert`): an expect/assert inside an if, ternary, logical expression, catch clause or `.catch()` callback of a `test`/`it` body runs only on that path, so the test passes without it. Exempt as the rule does: finally, loops, `.rejects`/`.resolves`, helpers declared in the test. Go inapplicable (`if got != want { t.Fatalf }` is the idiom). Edit-scoped. | no |
| `mocked-subject` | (new) | high | A vi.mock/jest.mock/doMock/unstable_mockModule in a test whose relative path resolves to the module the test is named after (price.test.ts → price), replacing it: no factory (automock / __mocks__) or a factory that never loads the original. The test then exercises the mock. No lint rule judges which module is mocked; the shape follows the runners' documented mock semantics. Partial (importActual/requireActual/importOriginal/factory argument) and `{ spy: true }` mocks keep the real code and are not reported. Go inapplicable. Edit-scoped. | no |
| `flaky-mask` | (new) | high | An edit that masks a flaky test: a test timeout raised (test-call timeout argument, testTimeout/hookTimeout/timeout, jest.setTimeout, this.timeout), a retry added or raised (SonarJS S5973 jest.retryTimes / this.retries; Vitest/Playwright retry/retries; not CI-gated), or a fixed sleep added to a test (eslint-plugin-playwright no-wait-for-timeout, extended to a setTimeout promise and Go time.Sleep in _test.go; zero delays and commented sleeps exempt). Edit-scoped. | no |
| `floating-promise` | (new) | high | typescript-eslint `no-floating-promises`, approximated without types: a bare expression statement calling a function declared `async` or annotated `: Promise<…>` in the same file or exported so from an in-repo module the file imports (read from disk). Handled (await, return, void, .then/.catch chains, assigned or passed results) is not reported; unresolved callees are not judged. Go inapplicable (no promise values). Edit-scoped. | no |

---

## Session 6 — react (7 rules)

Emit sites: `reactAnalyzer.ts`. `performance` carries one `suggestion` sub-path
and `raw-element` is dynamic (`warning` when `componentMap` is set, else
`suggestion`); both are recorded at their dominant/configured severity.

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `hooks-naming` | warning | high | A hook outside the `use*` convention is a naming smell that has not bitten. | yes |
| `complexity` | warning | high | An over-complex component is off-scale complexity that has not bitten. | yes |
| `missing-props` | warning | high | Missing prop-types is a type-safety smell that has not bitten. | yes |
| `no-error-boundary` | warning | severe | A tree without an error boundary crashes the whole app on one throw — anchored severe. | no |
| `performance` | warning | high | Missing memoization causes re-renders, a performance smell that has not bitten. | yes |
| `accessibility` | warning | severe | An inaccessible component fails WCAG — a defect that surfaces for assistive-tech users. | no |
| `raw-element` | warning | high | A raw element where the project uses a wrapper is a convention smell. | yes |

---

## Session 7 — schema (23 live)

Emit sites: `jsonSchema.ts` (JSON validation), `codeAnalysis.ts` (SQL/table
rules), `UniversalSchemaAnalyzer.ts` (`missing-schemas`). (`file-error` was
removed in 4.1.0 — see Session 19; `stale-table-reference` was added in
Session 16, bringing the analyzer to 24 live.)

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `missing-schema-declaration` | suggestion | high | A missing `$schema` declaration is a convention gap that has not bitten. | no |
| `invalid-json` | warning | critical | The file cannot be parsed at all — broken now. | yes |
| `undefined-required-field` | warning | severe | A required field is not defined in `properties` — the schema is wrong and surfaces. | no |
| `invalid-type` | warning | severe | A declared type is not a valid JSON-Schema type — the schema is wrong. | no |
| `invalid-range` | warning | severe | `minimum > maximum` is a contradictory constraint — the schema is wrong. | no |
| `type-mismatch` | warning | severe | Data does not match the declared field type — surfaces on validation. | no |
| `string-too-short` | warning | severe | Data violates `minLength` — surfaces on validation. | no |
| `string-too-long` | warning | severe | Data violates `maxLength` — surfaces on validation. | no |
| `pattern-mismatch` | warning | severe | Data fails the declared pattern — surfaces on validation. | no |
| `invalid-format` | warning | severe | Data fails the declared format — surfaces on validation. | no |
| `below-minimum` | warning | severe | Data is below the declared minimum — surfaces on validation. | no |
| `above-maximum` | warning | severe | Data is above the declared maximum — surfaces on validation. | no |
| `too-few-items` | warning | severe | Array is below `minItems` — surfaces on validation. | no |
| `too-many-items` | warning | severe | Array is above `maxItems` — surfaces on validation. | no |
| `missing-required-field` | warning | severe | A required field is absent — surfaces on validation. | no |
| `unexpected-property` | warning | severe | An undeclared property is present — surfaces on validation. | no |
| `enum-mismatch` | warning | severe | Value is not in the declared enum — surfaces on validation. | no |
| `dynamic-sql-construction` | suggestion | critical | User-controlled SQL built by interpolation is injectable now — anchored critical. | yes |
| `table-naming-convention` | suggestion | high | A table name off the naming convention is a style smell that has not bitten. | no |
| `unknown-table` | suggestion | critical | A query against a table that does not exist fails when it runs — anchored critical. | yes |
| `missing-schemas` | warning | severe | Schema validation is configured but no schemas exist — the guard you think is up is down. | no |
| `reserved-word` | warning | severe | A reserved word as a table name breaks when the SQL runs. | no |
| `too-many-queries` | warning | high | A function issuing many queries is a chatty-perf smell that has not bitten. | yes |

---

## Session 8 — schema-validator (3 live)

Emit sites: `SchemaValidator.ts`. (`field-mismatch`, `constraint-mismatch`, and
`version-mismatch` were removed in 4.1.0 — see Session 19.)

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `schema-field-mismatch` | warning | severe | Declared field type-name strings differ across schemas — anchored severe. | no |
| `missing-field` | warning | severe | A field is present in one schema but absent in the other — surfaces on integration. | no |
| `extra-field` | warning | severe | A field is present where the schema does not declare it — surfaces on integration. | no |

---

## Session 9 — api-contract (removed, 4.1.0)

All six `api-contract` rules (`api-type-mismatch`, `missing-endpoint`,
`api-extra-field`, `api-missing-field`, `method-mismatch`, `auth-mismatch`) were
`cannot-fire` and removed outright — see Session 19. `APIContractAnalyzer` is now
a no-op returning `[]`, pending real endpoint/call extraction. No rows remain.

---

## Session 10 — dependency-graph (9 rules)

Emit sites: `DependencyGraphBuilder.ts` (issue/suggestion pairs) and the
Stage-4 reducer in `pipelineAdapters.ts` (`unreferenced-module`). The four
`*Type` "resolution" rules pair one-to-one with their issue — same underlying
finding, same level.

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `circular-dependency` | warning | severe | A module cycle breaks initialization order — it surfaces (anchored). | no |
| `tight-coupling` | warning | high | Tight coupling is design debt that has not bitten. | yes |
| `orphaned-nodes` | suggestion | severe | A node nothing connects to is dead code — same class as `unreferenced-module`. | yes |
| `unreferenced-module` | warning | severe | A module nothing imports is dead code — anchored severe. | no |

> Retired (feat/language-parity): `break-cycles`, `reduce-coupling` and `review-orphans` — each was the action form of the row above it, emitted unanchored (file `(multiple)`, line 0), so the hook-contract guard dropped every finding. Their remedy is now the parent finding's `resolution`; the IDs are tombstones in `src/ruleAliases.ts`.


---

## Session 11 — invariants (2 rules)

Emit sites: `invariantsAnalyzer.ts`. These are the two *fixed* internal IDs;
user-defined invariant rule IDs vary per project and are not in scope here.

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `config-error` | critical | critical | A malformed `.codeauditor.json` means declared laws are not enforced — broken now. | no |
| `engine-error` | warning | severe | The rule engine threw on a rule — a defect that surfaces as an unenforced law. | no |

---

## Session 12 — styles (10 rules)

Emit sites: `UniversalStylesAnalyzer.ts`. The whole family is design-system
consistency; the spec anchors `styles/off-scale` and `styles/undefined-class` to
high, so the rest of the family follows.

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `styles/value-drift` | warning | high | A color drifting off the token is a design-consistency smell that has not bitten. | yes |
| `styles/off-scale` | warning | high | A value off the spacing scale is a design smell — anchored high. | yes |
| `styles/undefined-class` | warning | high | A class with no definition is a styling gap — anchored high. | yes |
| `styles/undefined-class-disabled` | suggestion | high | Detector-availability notice, not a code defect — still a gap, not a bite. | no |
| `styles/token-bypass` | warning | high | A raw value where a token belongs is a design smell that has not bitten. | yes |
| `styles/mechanism-fragmentation` | warning | high | Many styling mechanisms is a maintainability smell that has not bitten. | yes |
| `styles/mechanism-mixing` | suggestion | high | Mixed mechanisms in one file is a maintainability smell. | no |
| `styles/declaration-set-similarity` | suggestion | high | Similar declaration sets are a DRY smell that has not bitten. | no |
| `styles/z-index-sprawl` | warning | high | Z-index sprawl is a maintainability smell that has not bitten. | yes |
| `styles/z-index-singleton` | suggestion | high | A one-off z-index value is a maintainability smell. | no |

---

## Session 13 — conventions (5 rules)

Emit site: `UniversalConventionsAnalyzer.ts`. All five domains ship at
`suggestion`. They are mined-deviation smells — a minority import style or wrong
casing is a consistency smell that has not bitten. The spec places the
documentation family at high; convention deviation is the same class of
consistency gap.

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `conventions/usage-pair` | suggestion | high | A function missing its co-occurring call is a convention gap that has not bitten. | no |
| `conventions/import-form` | suggestion | high | A minority import style is a consistency gap that has not bitten. | no |
| `conventions/error-handling` | suggestion | high | An off-pattern error-handling shape is a consistency gap that has not bitten. | no |
| `conventions/export-shape` | suggestion | high | A minority export style is a consistency gap that has not bitten. | no |
| `conventions/naming` | suggestion | high | Wrong casing is a consistency gap that has not bitten. | no |

---

## Session 14 — cross-domain (5 rules)

Emit site: `CrossDomainAnalyzer.ts` (entry rule: all findings at `suggestion`).
Two rules describe data-flow defects that surface when the read or the write
actually happens, so they rise above the mechanical baseline; the rest are
smells.

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `cross-domain/written-never-read` | suggestion | high | A table written but never read is a dead-write smell that has not bitten. | no |
| `cross-domain/read-never-written` | suggestion | severe | A table read but never written means every read fails — it surfaces on the first read. | yes |
| `cross-domain/multi-table-write` | suggestion | high | A function writing too many tables is a coupling smell that has not bitten. | no |
| `cross-domain/no-validator-reachable` | suggestion | severe | A writer that reaches no validator means unvalidated data enters the system — it surfaces as corrupt state. | yes |
| `cross-domain/uncovered-risk` | suggestion | high | A top-risk function with no test coverage is a coverage smell that has not bitten. | no |

---

## Session 15 — go-subprocess (5 rules)

Emit site: `src/languages/go/analyzer-src/analyzer.go` (the `imports`, `errors`,
`goroutines`, and `channels` analyzers — the non-SOLID half of the Go subprocess;
the SOLID half was assigned in Session 1). These five rules were discovered
during the R4 emit-site sweep: they are live (they fire on Go files) but were
absent from the original 105-rule inventory, which is why the running total
reconciles to 111, not 106.

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `imports/import-organization` | suggestion | high | Mis-grouped imports (stdlib vs third-party) are a consistency gap that has not bitten. | no |
| `imports/import-style` | warning | high | A dot import is a latent namespace-pollution hazard that has not bitten until a name collides. | yes |
| `errors/error-handling` | suggestion | severe | A dropped error is silently swallowed — a defect that surfaces when the error path runs. | yes |
| `goroutines/concurrency` | warning | severe | A goroutine launched with no synchronization is a race that surfaces intermittently. | no |
| `channels/channel-deadlock` | warning | critical | A guaranteed same-goroutine unbuffered-channel deadlock is broken now. | yes |

---

## Session 16 — reconciliation (Spec 54 conformance guard)

The conformance guard (`src/analyzers/__tests__/severity-ledger-conformance.test.ts`)
asserts, in both directions, that every emit site's most-severe level equals its
ledger row — the same drift-guard shape as Spec 46's SKILL.md check. Building it
surfaced four discrepancies the earlier sessions either missed or recorded under
an intent that later changed. Each is corrected here; the earlier rows stand as
the record of what was decided then.

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `missing-org-filter` | severe | critical | A query on a tenant-scoped table with no org/tenant *predicate* is a live data-isolation breach — "already wrong in production", so critical, not severe (the emit site carries this comment). The rule means "no tenant predicate", not "no filter": a query scoped by primary key (`WHERE id = $1`) still fires because it is scoped by id, not by tenant. | yes |
| `styles/undefined-class` | high | severe | The near-miss/not-found split: a class one edit from a defined class is a typo (a defect with a rename resolution) → severe; a class with no near-miss is a coverage gap → off-ladder diagnostic. This row is the near-miss side. | yes |
| `stale-table-reference` | critical | critical | Missed by the original sweep — a whole-program schema rule (a table CREATE'd then DROP'd in a migration with a live code reference). Emits critical; recorded here at the emitted level. | no |

Off-ladder moves (the earlier severity is superseded — these are diagnostics
now, never counted in finding totals):

- `config-error` (Session 11, was critical) → diagnostic `config-error` (Spec 59).
- `engine-error` (Session 11, was severe) → diagnostic `engine-error` (Spec 59).
- `styles/undefined-class-disabled` (Session 12, was high) → diagnostic
  `undefined-class-disabled`.
- `undefined-class-not-found` — the not-found half of the undefined-class split;
  new as a diagnostic (no earlier severity row).

`sql-injection-risk` sub-path (already correct, recorded for completeness): raw
interpolation → `critical`, manual quote-escaping → `high`. The ledger records
the worst case (`critical`); the guard compares `max(emit) === ledger`, so the
`high` sub-path does not read as drift.

Session 15 notation: the five Go-subprocess rules were recorded under
`analyzer/rule` form (`imports/…`, `errors/…`, `goroutines/…`, `channels/…`)
while the emitted and registered IDs are bare (`import-organization`,
`import-style`, `error-handling`, `concurrency`, `channel-deadlock`). The guard
encodes that alias rather than rewriting Session 15.

---

## Sweep complete

99 live severity rules assigned — `critical` 9, `severe` 36, `high` 54 — plus
4 diagnostics (off-ladder). (The 10 `cannot-fire` rules noted at the time were
later removed in 4.1.0 — see Session 19.)
Every row above records current (effective) severity, new level, reason, and
whether it departs from the mechanical remap baseline.

---

## Session 17 — security (3 rules)

Emit site: `src/analyzers/universal/UniversalSecurityAnalyzer.ts` (the three
Spec 61 R6 rules that should have caught the twelve hand-found security
defects). Each is live — it fires on the pre-fix tree at the proof sites and
goes quiet on the fixed tree — so all three are assigned severity rather than
`cannot-fire`.

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `command-injection-risk` | suggestion | critical | A shell/process command built by interpolation/concatenation turns a value into a shell command — arbitrary code execution at audit time. | yes |
| `dynamic-require-of-project-path` | suggestion | critical | `require()`/`import()` of a path discovered from the project tree executes a repo-supplied file — the config-trust-boundary breach. | yes |
| `unescaped-html-interpolation` | suggestion | severe | A data value interpolated into an HTML template without escaping is stored XSS in the dashboard/report. | yes |

The three bring the live total to 102 (`critical` 11, `severe` 37, `high` 54).
The `unescaped-html-interpolation` rule is `severe` rather than `critical`: it
gates only when a string actually carries markup — a serious but not
always-code-executing finding, unlike the two process/config rules which are
arbitrary execution.

---

## Session 18 — unfiltered-query read case (Spec 62 A1.4)

`unfiltered-query` was narrowed to *writes* at Spec 55 (commit 22facb1). Spec 62
Amendment A restores a *read* case, but tenant-scoped: a filterless read of a
table that carries declared/discovered tenancy (`requiresOrgFilter`), on top of
the unchanged write case. Severity is unchanged — both sub-cases stay `high`:

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `unfiltered-query` (write) | high | high | A mass `DELETE`/`UPDATE` with no WHERE/HAVING/LIMIT is a mutation foot-gun that has not bitten. | no |
| `unfiltered-query` (read) | high | high | A filterless full-table read of a *tenant* table is a full-scan smell that has not bitten. The tenant-isolation concern it also raises is already priced by `missing-org-filter` (critical); this rule stays the "no filter at all" smell one rung below. | no |

The read case reuses `requiresOrgFilter` (the same tenancy determination as
`missing-org-filter`) so the write and read sub-cases cannot drift to two
different tenant sets. No new severity, no running-total change: `unfiltered-query`
remains `high`.

---

## Session 19 — remove the ten `cannot-fire` rules (4.1.0)

All ten `cannot-fire` rules were removed outright — registry entry, emission
site, and ledger row — rather than kept as standing no-severity findings:

- **schema** — `file-error` (1).
- **schema-validator** — `field-mismatch`, `constraint-mismatch`, `version-mismatch` (3).
- **api-contract** — `api-type-mismatch`, `missing-endpoint`, `api-extra-field`,
  `api-missing-field`, `method-mismatch`, `auth-mismatch` (6).

Each had no reachable emission site (legacy alias, or a predicate reading a
field no extractor ever populated). They were removed because a rule that can
never fire is a standing finding about the analyzer, not a rule to assign
severity to; keeping them meant the `cannot-fire` class sat on the ledger forever
while nothing could gate it. The ten IDs are tombstoned in
`src/ruleAliases.ts` so a stale reference reports *why* each was removed.

No severity row is added or removed for a live rule. The `cannot-fire` count
drops 10 → 0; the live severity total is unchanged at 102. The
`api-contract` analyzer is now a no-op (returns no violations) pending real
endpoint/call extraction; the `schema-validator` aliases and the schema
`file-error` path were deleted with their emission sites.

---

## Session 20 — unreferenced-module overclaim (directive E)

Session 10 anchored `unreferenced-module` at `severe` on the claim "a module
nothing imports is dead code." That claim overstates what the analysis proves:
the filter shows only that *no importer was resolved from this tree*, not that
the module is dead. A module reachable only via a computed specifier
(`import(someVar)`) or an external entry this tree cannot see would be reported
dead when it is merely unresolved. The finding wording and disposition are
corrected to the proven claim; severity drops `severe` → `high` (absence of
evidence is not proof of a defect).

| Rule | Current (effective) | New level | Reason | Disagrees |
|---|---|---|---|---|
| `unreferenced-module` | severe | high | "No importer resolved from this tree" proves unreferenced, not dead — a computed specifier or external entry keeps it live. The evidence is absence, so the defect has not bitten. | yes |
