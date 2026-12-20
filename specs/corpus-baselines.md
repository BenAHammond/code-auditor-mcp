# Corpus baselines — post-rework (Spec 49 acceptance #10)

Re-pinned after the 33-rule crude sweep (Sessions 1–27) and the after-33 pass
(Sessions 28–30). Each row is `analyzer::rule → count`, full per-rule
attribution so any future delta can be attributed to a named cause.

Measured read-only with `scripts/measure-corpus-counts.ts`
(`CODE_AUDITOR_DATA_DIR=/tmp/ca-baseline-<name> npx tsx scripts/measure-corpus-counts.ts <corpus>`),
which runs the same `runAuditDispatch` path the CLI uses and writes nothing into
the target project.

**Corpora measured**: recall-protocol, hhra-org, knex, primer-css, blitz, endless-guessing.
**Corpora not on disk** (could not be re-measured): gin, svelte-realworld.

Timestamp: 2026-09-07.

Re-verified 2026-09-08 against the current build. All five corpora reproduce
exactly except two transcription errors in the original pin, corrected above:
knex `solid::function-length` was recorded 60 but measures 59 (total 404, not
405); primer-css was missing a `styles::styles/token-bypass` finding of 1 (total
125, not 124). Both were verified by re-measuring the pin commit itself
(`81efaeb`) — the recorded numbers never matched that tree, so these are ledger
errors, not analysis changes.

## Spec 68 Thing 2 (#312) — query-builder shape test (2026-09-28)

The `data-access-calls` producer's receiver-name blind spot is replaced with a
*shape test*: a query-builder chain is discovered by its verb-plus-companion
grammar (`.select().from(`, `.insert().values(`, `.update().set()/.where(`,
`.delete() + .where(`) or the Prisma object form (`<recv>.<Model>.<verb>({
where, data })`), not by what the receiver is named. `DB_RECEIVER_NAMES` is not
grown; it still serves the raw-SQL path (`db.exec(sql)`), which has no chain
grammar.

The extraction-completeness sweep (independent builder-site count vs. extracted
calls) measures the residual receiver-name blind spot — the builder sites still
not admitted after the shape test. Delta per corpus:

| corpus | extracted (before → after) | residual gap (before → after) |
| --- | --- | --- |
| hhra-org | 158 → 334 | 200 → 24 |
| blitz | 61 → 124 | 6 → 4 |
| openstatus | 1656 → 2186 | 561 → 67 |
| recall-protocol | 1848 → 1848 | 98 → 98 |
| go-data-access | 0 (Go-only) | 0 |

New findings sampled (not a name-list patch — real tenant/query defects that
stay): `loop-query` ×7 on hhra-org (genuine N+1), ×2 on blitz; no phantom
`unfiltered-query`/`sql-injection-risk` findings. `sample_ownership` extracts
(4 calls resolving `sampleOwnership → sample_ownership` and `organizations`),
confirming the #311 alias chain fires.

The residual gap is dominated by true negatives (Map/URLSearchParams/Set/Headers/
R2/`cookies.delete`, `createHash()`/`createHmac()` `.update`, Stripe/Slack/tRPC/
Hono receivers, `this.cache.delete`) plus a small real miss: a *variable-split*
builder whose companion verb lives in a prior statement (`baseQuery.where(…)`,
`countBase.where(…)`, `statsQuery.where(…)`). A third admitter — catalog-resolved
argument — was rejected: the residual has no bare `.from(table)`/`.query(table)`
chain whose verb argument resolves to a catalog table, so catalog resolution
would not close it and would re-introduce the under-discovery failure one layer
up.

Pinned as a gate: `scripts/verify-extraction-completeness.ts` + `bench/baselines/
extraction-completeness.json` (hhra-org 24, blitz 4, openstatus 67,
recall-protocol 98), wired into `verify:close` and unit-tested for liveness. The
next unseen idiom, or an extractor regression, moves a number instead of a quiet
report.

Re-pinned 2026-09-10 after Spec 52 (findings from a real D1/Workers project
audit). Three defect fixes moved four rules on recall-protocol, two on knex,
and one on hhra-org; every delta is attributed and no genuine N+1 was lost:

- `data-access::loop-query` 301 → 290 (recall-protocol). **−11** — the
  accumulate-then-batch shape (`stmts.push(db.prepare(sql).bind(x))` consumed by
  one `.batch()` after the loop) is no longer flagged as N+1. Genuine N+1s — an
  eager call (`.run()`/`.all()`/`.exec()`) in a loop, *including* a
  `db.prepare(sql).bind(x).run()` chain — still fire (pinned by
  `item-06-chained-prepare-run-in-loop.ts`).
- `schema-code::too-many-queries` 95 → 84 (recall-protocol). **−11** — the net
  of two changes. (a) `.prepare()` SQL is statement construction, not execution,
  so it is no longer counted as a query — this removes pure statement factories
  (`stmts.push(db.prepare(sql))` with no eager call). (b) Eager execution
  methods (`.run()`/`.all()`/`.first()`/`.raw()`/`.batch()`, including the typed
  D1 forms `.all<T>()`/`.first<T>()`) are counted as queries, so a genuine
  `db.prepare(sql).bind(x).all<Row>()` chain still fires. The remaining −11 are
  accumulate-then-batch builders with no eager execution.
- `cross-domain::cross-domain/read-never-written` 21 → 14 (recall-protocol).
  **−7** — a table written via an upsert form is no longer misread as
  "read but never written".
- `cross-domain::cross-domain/written-never-read` 8 → 10 (recall-protocol).
  **+2** — the four upsert forms (`INSERT OR IGNORE`/`OR REPLACE INTO`,
  `REPLACE INTO`, `INSERT … ON CONFLICT … DO UPDATE`) are now classified as
  writes, so two more written-never-read tables surface.
- `schema-code::too-many-queries` 181 → 196 (knex). **+15** — `REPLACE INTO` is
  now counted as a query (+2, the INSERT pattern previously missed it), and
  eager methods `.raw()`/`.run()`/`.all()`/`.first()` (knex's raw-SQL injection
  and better-sqlite3 statement execution) are counted as queries (+13).
- `schema-code::too-many-queries` 17 → 22 (hhra-org). **+5** — the typed eager
  forms `.all<T>()`/`.first<T>()` in hhra's data layer are now counted.

`cross-domain::cross-domain/multi-table-write` and `schema::unknown-table` are
unchanged on every corpus; primer-css and blitz show zero delta on all seven
rules. `cross-domain::cross-domain/no-validator-reachable` is notApplicable in
all five corpora (no validator wiring), so it never contributes.

Edge-case follow-up (same Spec 52 pass): `countQueries` no longer double-counts
the `DO UPDATE` / `KEY UPDATE` clause of an upsert (`INSERT … ON CONFLICT … DO
UPDATE`, `INSERT … ON DUPLICATE KEY UPDATE`) as a second query — the clause is
part of the one INSERT statement. This moved exactly one rule on one corpus:

- `schema-code::too-many-queries` 196 → 193 (knex). **−3** — knex's MySQL
  `ON DUPLICATE KEY UPDATE` raw-SQL test strings (14 occurrences) were counted
  as INSERT + UPDATE; now counted once.

No other corpus moved (recall-protocol 84, hhra-org 22 unchanged).

Re-pinned 2026-09-11 after the `solid/dependency-inversion` escapes-vs-held fix
(an external audit found it firing on a thrown error value, not a held
collaborator). Only that rule moved, on two corpora:

- `solid::solid/dependency-inversion` 20 → 12 (knex). **−8** — the dialect
  adapters and `Client` construct collaborators in factory/accessor methods that
  *return* them (`return new QueryBuilder(this)`, `return new Migrator(this)`,
  `return new Transaction(...)`) — escaped values, not held dependencies.
- `solid::solid/dependency-inversion` 12 → 11 (blitz). **−1** — a `return new
  Response(...)` value in the RPC server.

recall-protocol (3), hhra-org (8), and primer-css (0) are unchanged — the rule
still fires on genuine held collaborators everywhere it fired before, so this is
a false-positive narrowing, not a weakening to zero. gin and svelte-realworld
remain off-disk and unmeasurable.

The escape check also walks through transparent wrappers (`parenthesized_expression`,
`as_expression`, `type_assertion`, `satisfies_expression`, `non_null_expression`),
so `return new Foo() as Bar` and `throw (new AppError())` are cleared too; none
of the five corpora used that form in a class, so the counts above are unchanged
by it. Survivors sampled and confirmed field-held (not escaped): `GuildAgent`
(`this.#migrations = new SQLSchemaMigrations(...)`), `StrategistManager`
(`this.reconnect = new ReconnectController(...)`), `OrgTrackerDatabase`
(`this.pool = new Pool(...)`), `Client` (`this.logger = new Logger(...)` /
`this.pool = new KnexPool(...)` — still fires despite its many `return new X()`
factory accessors), `Generator` (`this.enquirer = new Enquirer()`).

Re-pinned 2026-09-11 after Spec 55 R1 (orphaned-nodes call-graph resolver). The
resolver's reference set was rebuilt: it was a flat global bare-name table built
from `metadata.callees` (only named `call_expression` callees — so anonymous
arrow functions, JSX tags, and bare function values were invisible). It is now a
scope-aware index (same file → same directory → unique global) built from
whole-file `fileReferences`, which walks every call site, JSX tag, and bare
identifier-in-`arguments`/`array` in the file. A name defined and called in one
file can no longer be orphaned, because its own file's reference set contains it.
Only `dependency-graph::orphaned-nodes` moved; every other rule reproduced
exactly on all five corpora (the total finding delta equals the orphan delta on
each):

- `dependency-graph::orphaned-nodes` 104 → 24 (recall-protocol). **−80** — React
  JSX components, top-level `main()` entry points, callbacks passed to
  `.map()`/array literals, and object-literal methods, all resolved by the
  whole-file walk. Sampled and confirmed: no genuine dead code lost.
- `dependency-graph::orphaned-nodes` 17 → 4 (hhra-org). **−13** — same causes.
- `dependency-graph::orphaned-nodes` 17 → 7 (knex). **−10** — same causes.
- `dependency-graph::orphaned-nodes` 5 → 0 (primer-css). **−5** — same causes.
- `dependency-graph::orphaned-nodes` 47 → 44 (blitz). **−3** — blitz's orphans
  are almost all a *different* class: `export default <const>` page components
  (Next.js file-system routing, no in-code call site) and module-internal
  helper consts (`withBrand`/`branded`/`spinner`/`variable`, `seed`). Those are
  entry-point-by-convention / default-export-visibility, not "defined and called
  in one file", so R1's resolver does not (and per the spec should not) touch
  them. The remaining 44 are unchanged from the prior pin — a clean narrowing,
  not a regression.

No fourth exclusion was added; the change is a widening of what "referenced"
means, not a carve-out for any shape.

Re-pinned 2026-09-11 after Spec 55 R2 (`multi-table-write` batch recognition).
A function whose writes are accumulated into prepared statements and committed
with a single `.batch()` (Cloudflare D1 / SQLite atomic batch) is now treated as
its own transaction scope, so the multi-table shape no longer flags. Detection
re-parses the file and checks whether an enclosing function of the write line
contains `.batch(` — function-scoped, not file-scoped, so an unrelated batch in
the same file never suppresses a genuine finding. Only
`cross-domain::cross-domain/multi-table-write` moved, on recall-protocol; every
other corpus reproduced exactly:

- `cross-domain::cross-domain/multi-table-write` 10 → 7 (recall-protocol). **−3**
  — `heroes/[id]/index.ts` `PATCH`, `admin/ability/extraction.ts` `POST`, and
  `build-articles.ts` `upsertStoredBuildArticle` each commit 4 tables in one
  `db.batch([…])`; verified by reading the source. The 7 survivors write ≥4
  tables with no batch commit (eager `.run()` per statement).

(On the Spec 55 target corpus, endless-guessing, the two §1.3 findings —
`mergeClosed` and `flush` — both drop to 0 by the same rule.)

Re-pinned 2026-09-11 after Spec 55 R3 (`loop-query` / `unfiltered-query` /
`too-many-queries` test-file exclusion). The three query-shape rules are now
excluded from test files at the *rule* level — a new language-agnostic
predicate (`isTestOrSpecPath`: `*.test.*` / `*.spec.*` filenames and `test/` /
`tests/` / `__tests__/` directory segments, plus Go `*_test.go`) — not a
severity cap (that mechanism was removed in Spec 54). Security and org-filter
rules (`sql-injection-risk`, `missing-org-filter`, `hardcoded-connection`)
still fire on test files, since a hardcoded connection in a test is as real a
signal as in production. Only the three query-shape rules moved; every other
rule reproduced exactly (the total delta equals the three-rule delta on each
corpus):

- `schema-code::too-many-queries` 193 → 3 (knex). **−190** — knex's `test/`
  integration suite (244 `.js` files exercising the query builder) was
  essentially the entire rule; the three survivors are in `lib/` (real source).
- `data-access::unfiltered-query` 15 → 1 (knex), 30 → 22 (blitz), 32 → 31
  (recall-protocol). **−14 / −8 / −1** — query-without-filter in test fixtures.
- `schema-code::too-many-queries` 22 → 21 (hhra-org). **−1**.
- `data-access::loop-query` 6 → 2 (knex). **−4** — test loops that were
  correctly flagged as N+1 but live in `test/`.
- `data-access::loop-query` 290 (recall), 18 (hhra), 2 (blitz) — **unchanged**:
  those findings are on `scripts/**` (real backfill/migration scripts that run
  genuine queries in loops) and `fixtures/**`, not test files, so R3 does not
  touch them. This is the correct boundary: scripts and fixtures are not test
  files.

On the Spec 55 target corpus (endless-guessing), the nine §2 test-file findings
drop to 0 — `loop-query` ×5, `unfiltered-query` ×2, `too-many-queries` ×2. The
three §1.4 *non-test* `loop-query` findings (`replayFanOut`, `Leaderboard.apply`,
the auth uniqueness probe) are deliberately left in place — R3 scopes test files
only, and those are source files (§1.4 has no R in the spec; flagged separately).

**Removed-capping enumeration (R3's second half).** Spec 54 deleted path-profile
severity capping; `excludeFromGate` now scopes profile-matched files out of the
blocking gate, but their findings report at full severity. The reporter asked
what those findings are. On recall-protocol, the built-in `scripts-and-tests`
profile (paths `scripts/**`, `tests/**`, `test/**`, `__tests__/**`,
`fixtures/**`, `*.test.*`, `*.spec.*`) matches **486** advisory findings
(measured via `scripts/measure-profile-findings.ts`; the reporter's "672" was a
different snapshot — this tree re-measures 486). Every one is on a
`scripts/**` or `fixtures/**` file (the test-file subset is 0 after R3 — the
recall `tests/` files are vitest mocks that do not fire these rules), so the
query-shape exclusion does not change them. Per-rule:

| analyzer::rule | count |
| --- | --- |
| solid::function-length | 244 |
| data-access::loop-query | 72 |
| documentation::function-documentation | 60 |
| conventions::conventions/error-handling | 29 |
| schema-code::too-many-queries | 24 |
| solid::parameter-count | 17 |
| conventions::conventions/import-form | 5 |
| data-access::unfiltered-query | 5 |
| dependency-graph::orphaned-nodes | 5 |
| solid::solid/method-complexity | 5 |
| dry::dry/similar-expression | 4 |
| cross-domain::cross-domain/read-never-written | 3 |
| data-access::complex-query | 3 |
| conventions::conventions/usage-pair | 2 |
| data-access::sql-injection-risk | 2 |
| schema::unknown-table | 2 |
| styles::styles/undefined-class | 2 |
| cross-domain::cross-domain/written-never-read | 1 |
| dependency-graph::tight-coupling | 1 |

These are all gate-excluded (the profile sets `excludeFromGate: true`), so none
blocks; they report at full severity because a backfill script with a 244-line
function or an unfiltered query is a real, if lower-priority, signal. The three
query-shape rules are the only ones R3 excludes from the rule entirely — the
rest remain profile-scoped, which is the intent: capping is gone, and the honest
replacement for *query-shape noise in test files* is rule exclusion, not a
severity ceiling.

Re-pinned 2026-09-11 after Spec 55 R4 (`no-error-boundary` recognizes
`getDerivedStateFromError`). The rule fires on a class component that renders an
error UI but implements neither `componentDidCatch` nor the React-recommended
static form `static getDerivedStateFromError(error)`. The static getter was
missing from the detection, so a component that *does* implement
`getDerivedStateFromError` was wrongly flagged. Only `react::no-error-boundary`
moved; every other rule reproduced exactly:

- `react::no-error-boundary` 103 → 0 (recall-protocol). **−103** — all 103 were
  class components whose boundary logic is the static `getDerivedStateFromError`
  lifecycle method (the preferred render-only-fallback form) rather than
  `componentDidCatch`.
- `react::no-error-boundary` 79 → 0 (hhra-org). **−79** — same cause.
- `react::no-error-boundary` 16 → 0 (blitz). **−16** — same cause.

knex and primer-css are unchanged (0). The rule still fires on a component that
renders an error UI with neither lifecycle method — a genuine missing boundary,
not a weakening to zero (pinned by `reactErrorBoundary.spec.ts`).

Re-pinned 2026-09-11 after Spec 55 R5 (`unfiltered-query` + `complex-query`
contracts). Both rules had fired on the wrong shape; each now has an honest
predicate. `unfiltered-query` targets an unfiltered *write* — a DELETE/UPDATE
with no WHERE/HAVING/LIMIT row-limiting clause (a mass-mutation foot-gun) — not
an unfiltered read; `complex-query` targets a genuinely join-heavy query (many
tables), not a mere subquery. The two rules moved together, only on the corpora
that had either shape:

- `data-access::unfiltered-query` 31 → 68 (recall-protocol). **+37** — the
  unfiltered writes now caught outweigh the unfiltered reads no longer flagged.
- `data-access::complex-query` 67 → 1 (recall-protocol). **−66** — the 66 were
  subquery-shaped queries, no longer "complex" under the corrected contract.
- `data-access::unfiltered-query` 0 → 4 (hhra-org). **+4**.
- `data-access::unfiltered-query` 22 → 0 (blitz). **−22** — all 22 were
  unfiltered reads.
- `data-access::unfiltered-query` 1 → 1 (knex). Unchanged — the lone finding is
  an unfiltered write, which the corrected contract still flags.

primer-css is unchanged (0 on both rules). The corrected contracts are pinned by
the `data-access-rules` fixture (true positive + near-miss negative for each).

Re-pinned 2026-09-11 after Spec 55 R6 (`styles/off-scale` reads declared tokens).
The rule no longer infers a scale from hardcoded Tailwind constants; it reads the
project's *declared* scale from the style index (`style_tokens`: Tailwind theme
`spacing.*`/`fontSize.*` tokens and CSS custom-property `--space-*`/`--font-size-*`
tokens) and flags only values outside a scale the project actually declares.
Where a family declares no scale, the rule is `notApplicable`, not a guess. Only
`styles::styles/off-scale` moved:

- `styles::styles/off-scale` 735 → 984 (recall-protocol). **+249** — recall
  declares its spacing scale as CSS custom properties (`--space-*` in
  `theme.css`/`global.css`) and a Tailwind `@theme`; that declared scale is
  tighter than the hardcoded Tailwind defaults the old rule inferred, so more
  genuinely off-scale literals surface.
- `styles::styles/off-scale` 50 → 0 (blitz). **−50** — blitz's styles are
  styled-components/inline; it declares no spacing or font-size scale as tokens,
  so the rule is `notApplicable`.
- `styles::styles/off-scale` 101 → 0 (primer-css). **−101** — primer declares
  its spacing scale as Sass `$spacer-*` variables, which the style index does not
  capture (it captures CSS custom properties and a Tailwind theme only), so no
  scale is declared and the rule is `notApplicable`. This is within R6's scope —
  the rule reads what the index can see — but the Sass-variable gap is noted
  rather than papered over.

On the Spec 55 target corpus (endless-guessing), the 12 §4 off-scale findings
drop to 0 — `styles.css` declares `--radius`/`--radius-sm`/`--tap` and color
tokens but no spacing or font-size scale, so `notApplicable` is the honest
answer, not "13px is off a scale the project never declared". `styles/token-bypass`
(3 findings) is unchanged. A value genuinely outside a *declared* scale still
fires — pinned by unit tests (`is notApplicable when the project declares no
scale for the family`, `reads CSS custom-property tokens as a declared spacing
scale`).

Re-pinned 2026-09-12 after Spec 55 R5/R6 follow-up fixes (the second external
audit's acceptance pass sampled the new findings and found two over-firing
regressions in the new contracts — both real bugs, not explanations). Two guards
were restored; only `data-access::unfiltered-query` and `styles::styles/off-scale`
moved, on three corpora:

**`unfiltered-query` — the R5 re-target dropped the old rule's `tables.length > 0`
guard.** A DELETE/UPDATE-verb *method call* that extracts no string table read as
a SQL mass-write. A `this.update({…})` / `this.listeners.delete(x)` on an
in-memory class, or an ORM `db.update(schema).set(…).where(…)` whose table is a
schema object / runtime variable (not a string literal), is not a SQL mass
mutation. The old read-rule carried this guard and the write-rule must too.
Re-adding it drops 28 phantom / over-fired findings:

- `data-access::unfiltered-query` 68 → 45 (recall-protocol). **−23** — plain JS
  `update()`/`delete()` methods (`this.listeners.delete(x)` on a React state
  manager, etc.) with no SQL table at all.
- `data-access::unfiltered-query` 4 → 0 (hhra-org). **−4** — filtered Drizzle
  `.where(eq(…))` writes whose table is a schema-object reference.
- `data-access::unfiltered-query` 1 → 0 (knex). **−1** — a filtered
  `getTable(…).where('is_locked','=',0).update({…})` in `Migrator._lockMigrations`,
  whose table is a runtime variable. (This supersedes the R5 note that knex's lone
  finding was a genuine unfiltered write — it was a filtered query-builder method.)

  Honest caveat (deferred, not papered over): the guard keys on *extracted string
  tables*, so an ORM write against a schema object is invisible to the rule whether
  or not it is filtered — `hasQueryFilter` matches WHERE/HAVING/LIMIT *keywords*
  only, not an ORM `.where()`. That pre-existing gap is worth its own spec. The
  re-added guard is a false-positive narrowing, not a weakening: an unfiltered
  string-literal write (`db.exec("DELETE FROM users")`) still fires (pinned by
  `unfilteredQuery.spec.ts`).

**`styles/off-scale` — `detectOffScaleValues` flagged `px === 0` as off-scale when
the declared scale omits a zero step.** Zero is the absence of a value, not a
scale step — `margin: 0` / `padding: 0` (the universal reset) is never off-scale,
even when the project declares no `--space-0`. `TRIVIAL_VALUES` already treats
`'0'` as trivial, so two code paths disagreed about the same concept; the flag
loop now skips `px === 0`:

- `styles::styles/off-scale` 984 → 759 (recall-protocol). **−225** — the reset
  decls on every component. Of the 759 survivors, 381 are hardcoded px literals
  on Tailwind-default intermediate steps (2/6/10/14/28/36/56) that recall's sparse
  `--space-*` scale intentionally omits; the rest were off-scale before R6 too.

  Survivor-check (the 381 narrower-scale findings, the largest new block): all
  eight distinct values were read against source, one example each, and every one
  is a genuine hardcoded px literal off recall's declared scale — no false
  positives. Histogram `1×9, 2×50, 6×81, 10×117, 14×105, 28×13, 36×2, 56×4`.
  The values and properties report correctly; the only inaccuracy is line-number
  off-by-one (+1) for findings inside Astro `.astro` `<style>` blocks (e.g.
  `pricing.astro`, `DiscordCtaBand.astro`, `DuoArticleInline.astro`), where the
  reported line is one below the literal. `.css` files and inline-style cases are
  exact. This is a pre-existing line-positioning quirk in the language layer
  (positions inside embedded `.astro` `<style>` blocks report one line low), not
  R6-specific: it affects any rule reporting a position inside an embedded style
  block, not just `off-scale`. The value/property of a finding is unaffected —
  only its line anchor — so it is a line-position fix of its own, not a rule fix.

primer-css and blitz are unchanged (both rules are `notApplicable`/0 on them).

Re-pinned 2026-09-12 after Spec 56 R1 (`unfiltered-query` excludes upserts). An
upsert is keyed by construction — its conflict target / unique key scopes the row,
and an `INSERT` has no `WHERE` by definition — so "unfiltered INSERT" is not a
category. The rule's verb check read the `DO UPDATE` clause of
`INSERT … ON CONFLICT … DO UPDATE` as a mass `UPDATE`, flagging it. `isUpsertForm`
now gates the write check ahead of the verb (the four Spec 52 R2 spellings —
`INSERT OR IGNORE`, `INSERT OR REPLACE`, `REPLACE INTO`, `ON CONFLICT` — plus
MySQL's `ON DUPLICATE KEY UPDATE`). Only `data-access::unfiltered-query` moved, on
recall-protocol (the only corpus with live upserts); every other rule reproduced
exactly:

- `data-access::unfiltered-query` 45 → 6 (recall-protocol). **−39** — D1 upserts
  (`INSERT … ON CONFLICT … DO UPDATE` across `lib/`, `pages/api/`, `ops/`) were
  false positives. The 6 survivors are genuine `DELETE FROM t` with no WHERE
  (`hero-data-sync.ts` ×5: `powers`/`items`/`strategy_knowledge`/`hero_strategies`/
  `popular_builds`, and `reconciliation/fts-repair.ts` `strategies_fts`) — sampled
  and confirmed.

hhra-org (0), knex (0), blitz (0), and primer-css (0) are unchanged — none has a
live upsert on the unfiltered-query path. The rule still fires on a bare
`UPDATE t SET x = 1` / `DELETE FROM t` with no row-limiting clause (pinned by
`unfilteredQuery.spec.ts`, which now also pins the four upsert near-misses).

Re-pinned 2026-09-12 after the Spec 56 R4 `DELETE FROM` fix. The generic `FROM`
pattern in `sqlTablePatterns()` was matching `FROM users` in `DELETE FROM users`
as a *read* (a `select` ref), in addition to the `delete` ref — the same
token-without-context family as `SKIP LOCKED` read as a table and `REPLACE()`
mistaken for `REPLACE INTO`. `isDeleteFrom` now gates the `FROM` pattern so
`DELETE FROM` classifies as a write only. Two rules moved, on two corpora; every
other rule reproduced exactly:

- `cross-domain::cross-domain/written-never-read` 10 → 20 (recall-protocol).
  **+10** — tables that are only ever deleted (never SELECTed) were misread as
  "read" by the spurious `select` ref, which suppressed the finding. Ten such
  tables now fire: eight delete-only (`foundational_migration_flags`,
  `hero_knowledge_flags`, `hero_stadium_matchup`, `hero_stadium_synergy`,
  `hero_synergy`, `suggestions`, `hero_strategies_pruned`,
  `hero_technique_abilities`) and two written-and-deleted (`build_item_scores`
  update+delete, `build_read_sources` insert+delete). Sampled and confirmed: none
  of the ten has a `SELECT` anywhere, so each is a genuine write-never-read, not a
  reclassified false positive.
- `schema::unknown-table` 17 → 16 (knex). **−1** — `sqlite_sequence` in
  `lib/dialects/sqlite3/query/sqlite-querycompiler.js`
  (`delete from sqlite_sequence where name = …`) fired once for the `delete` ref
  and once for the spurious `select` ref; the second is gone.

`cross-domain::cross-domain/read-never-written` is **unchanged** on all five
corpora (recall 14, hhra 1, knex 4). A delete-only table still carries a `delete`
write row, so `read-never-written` ("read but never written") correctly does not
fire for it — the fix does not invert that rule. `schema-code::table-naming-convention`
(knex 1) and `schema-code::reserved-word` (blitz 4) are unchanged: their findings
are on `SELECT`/other contexts, not `DELETE FROM`. hhra-org, primer-css, and
blitz show zero delta (no raw `DELETE FROM` string literals / no SQL /
variable-named deletes). `multi-table-write` and `no-validator-reachable` read
the write set only, so they are unaffected.

Re-pinned 2026-09-12 after Spec 50 (size-threshold defaults recalculated, and the
project lint config made an authoritative threshold source). The size rules'
numbers were never chosen deliberately — `function-length` at 50 fired on any
function over ~one screen. Every default was raised to a defensible number with a
rationale recorded in the rule registry; the full old→new table lives in the Spec
50 plan and the CHANGELOG entry. Only the size rules moved; every other rule
reproduced exactly on all five corpora (the total finding delta equals the
size-rule delta on each). **None of the five corpora configures a size rule in
ESLint** (recall-protocol's flat config has only `no-restricted-syntax` + Node
globals; knex's `.eslintrc.js` only mocha/unused-vars; primer-css only
`languageOptions`), so the deltas below are entirely default raises — the lint
reader is validated by the fix contract, not a corpus delta. The Go size rules
fire on zero of the five corpora (no corpus contains `.go`), so their raises are
code-correctness changes validated by the Go specs, not a corpus delta.

- `solid::function-length` 902 → 95 (recall-protocol) / 381 → 32 (hhra-org) /
  59 → 9 (knex) / 3 → 0 (primer-css) / 88 → 3 (blitz). **−807 / −349 / −50 / −3 /
  −85** — the 50-line ceiling flagged ordinary handlers, React components, and
  backfill scripts; at 200 the survivors are genuine >200-line functions.
- `solid::parameter-count` 89 → 11 (recall-protocol) / 2 → 0 (hhra-org) /
  6 → 0 (knex) / 9 → 0 (blitz). **−78 / −2 / −6 / −9** — at 4 it flagged ordinary
  dependency-injected constructors and config functions; at 6 the survivors are
  genuinely >6-param signatures (an options object is warranted).
- `solid::solid/class-size` 31 → 15 (knex) / 3 → 2 (recall-protocol) / 1 → 0
  (hhra-org). **−16 / −1 / −1** — the 15-method ceiling flagged ordinary domain
  models and query builders; at 20 methods (and 150 aggregate complexity) the
  survivors are genuine god-objects.
- `solid::interface-size` 8 → 4 (knex). **−4** — at 20 members it flagged
  legitimate query-builder interfaces; at 25 the survivors (52-member
  `JoinClause`, 57-member `TableBuilder`, 191-member `QueryInterface`, 30-member
  `SchemaBuilder`) are genuinely oversized.
- `react::complexity` 66 → 29 (recall-protocol) / 36 → 6 (hhra-org) / 3 → 0
  (blitz). **−37 / −30 / −3** — at 10 it flagged ordinary components with a few
  conditionals; at 20 (ESLint's own `complexity` default) the survivors are
  genuinely intricate components.

`solid::solid/method-complexity` is unchanged (33 recall / 7 hhra / 1 blitz) —
McCC 50 was already a huge function and its survivors were genuine outliers, not
idiomatic code; the rationale documents why it is kept. `dependency-graph::tight-coupling`
(0.7) is unchanged — a density ratio, not a "size" number. recall-protocol
`interface-size` (2) and `method-complexity` (33) are unchanged.

Survivor sample (five, confirmed genuine by reading source): `executePipeline`
(12 params, `workers/discovery-drain.ts`), the build-editor `reducer` (675 lines),
knex `QueryInterface` (191 members), hhra `EtlPageClient` (1,103 lines, McCC 120),
blitz `upgradeLegacy` (1,383 lines). Each is unambiguously over the raised
threshold — no false positives.

Re-pinned 2026-09-15 after Spec 58 (two analyzer gaps on a real D1/Workers project,
endless-guessing — SQL assembled in a variable, and dynamic imports missing from
the import graph). Both fixes make the affected rules *see more*, so counts move in
both directions; a rule that stopped firing everywhere would have been broken. No
read/write-set or import-graph rule did.

**R1 — SQL assembled in a variable.** The schema table extractor
(`extractDbCallRefs`) read only a *direct* string/template-literal argument to a DB
call; a bare identifier holding SQL (`db.prepare(UPSERT_SQL)`) was silently treated
as table-free. Now the identifier resolves via the adapter's `resolveLocalConstant`
(same-module `const` bound to a string/template literal), and when it cannot resolve
(imported const, concatenated/ternary expression, call result) the query is reported
as `schema-code::unresolved-query` rather than as absence. Boundary: only
SQL-carrying methods (`exec`/`prepare`/`query`/`raw`/`execute`) resolve identifiers —
`batch`/`run`/`all`/`first` take a statements array or bound params, so a bare
identifier there is not SQL and is not reported; a direct string/template literal is
parsed for *every* method (node-sqlite3 `db.all(sql)` passes SQL as a literal).

**R2 — dynamic imports in the import graph.** `clCollectFileInfo` indexes
`import('./x')` / `require('./x')` with a static string argument as an import edge,
so a module reached only via `await import()` is live, not `unreferenced-module`. A
no-interpolation template literal (`` import(`./x`) ``) is a compile-time constant and
also resolves to an edge. A computed specifier (`import(someVar)`, an interpolated
template, or a call like `path.join(...)`) cannot resolve and is reported as
`dependency-graph::unresolved-dynamic-import` (reported, not silenced, not a confident
edge).

Deltas (every one attributed):

- recall-protocol **3157 → 3183** (+26).
  - `dependency-graph::unreferenced-module` 124 → 114 (**−10**, R2) — ten modules
    reached only via a static-string dynamic import are now counted live.
  - `schema-code::unresolved-query` 0 → 37 (**+37**, R1) — identifier-held SQL that
    cannot statically resolve (sampled: all `fn=sql` / `fn=countSql` / `fn=liveQuery`
    held in concatenated/ternary/imported expressions).
  - `cross-domain::cross-domain/written-never-read` 20 → 19 (**−1**, R1) — a table
    previously seen as written-only now has its const-bound SELECT read recognized.
- hhra-org **743 → 743** (0) — no computed dynamic imports, no identifier-held SQL.
- knex **112 → 124** (+12).
  - `dependency-graph::unresolved-dynamic-import` 0 → 11 (**+11**, R2).
  - `schema-code::unresolved-query` 0 → 1 (**+1**, R1) — `lib/execution/runner.js:241`,
    `fn=query`.
- primer-css **16 → 16** (0) — no DB access, no dynamic imports.
- blitz **721 → 736** (+15).
  - `dependency-graph::unresolved-dynamic-import` 0 → 14 (**+14**, R2).
  - `schema-code::unresolved-query` 0 → 1 (**+1**, R1).
- endless-guessing (now on disk, 87 files) → **23** (first pin). Its only
  `read-never-written` is gone (the metrics `UPSERT_SQL` const is now resolved, so the
  `metrics` table is seen as both written and read), and its only `unreferenced-module`
  is gone (`email.ts` reached via `await import('../lib/email')` now counts as live).
  The 3 `unresolved-query` are all `fn=sql` ternary/concatenated SQL
  (`routes/questions.ts:75`, `tests/e2e/harness-dev.ts:29`, `tests/e2e/helpers.ts:58`).

Survivor sample (standing contract — confirm the survivors are genuine, not a rule
gone silent): recall `written-never-read` survivors include `anon_strategist_claims`
(`INSERT OR IGNORE`, never SELECTed) and `foundational_migration_flags` (`DELETE`,
never SELECTed) — genuine written-only tables. blitz/knex `unresolved-dynamic-import`
are genuinely computed (`path.join(...)`, `process.env.KNEX_TEST`, `resolveFrom(...)`).
`read-never-written` still fires at 14 (recall) / 4 (knex) / 1 (hhra);
`written-never-read` at 19 (recall) / 1 (knex) / 2 (hhra); `unreferenced-module` at 114
(recall) / 60 (hhra) / 1 (primer).

Re-pinned 2026-09-15 after the Spec 58 follow-up (severity reclassification). The two
Spec 58 rules that reported an *unresolvable* case as a `high`-severity `Violation` —
`schema-code::unresolved-query` (SQL held in an unresolvable identifier) and
`dependency-graph::unresolved-dynamic-import` (a computed `import()`/`require()`
specifier) — are moved off the findings channel onto the coverage-diagnostics channel.
They are not defects: "the code is wrong" vs "the tool couldn't see" is the category
boundary, and every severity in the findings model is blocking, so unresolvable-but-
legitimate code (`` import(path.join(...)) ``, SQL in an imported constant) was gating
edits it could never fix. They now land in `metadata.diagnostics` as
`CoverageDiagnostic` (`unresolved-query` / `unresolved-dynamic-import`), still
**visible, counted, with file + line**, rendered in the "Coverage gaps" report section
that leads the report, and carried through `changed --json` — but never a gate. The
two rules are removed from the rule registry and the near-miss executor.

This is a 1:1 move, so each corpus's delta is exactly the removed-rule count and no
other rule moved (confirmed by re-measure; diagnostics re-counted via the measure
script's new "coverage diagnostics" section):

- recall-protocol **3183 → 3146** (−37). `schema-code::unresolved-query` 37 → a
  `unresolved-query` diagnostic (37).
- knex **124 → 112** (−12). `dependency-graph::unresolved-dynamic-import` 11 and
  `schema-code::unresolved-query` 1 → diagnostics (11 + 1).
- blitz **736 → 721** (−15). `dependency-graph::unresolved-dynamic-import` 14 and
  `schema-code::unresolved-query` 1 → diagnostics (14 + 1).
- endless-guessing **23 → 20** (−3). `schema-code::unresolved-query` 3 → a
  `unresolved-query` diagnostic (3).
- hhra-org **743 → 743** (0) and primer-css **16 → 16** (0) — neither corpus has an
  unresolvable query or computed specifier, so nothing moved.

Re-pinned 2026-09-19 at 4.0.1. The 4.0.0 release (severity rework) and the nine
4.0.1 fixes moved rules on five corpora; every corpus is re-measured at 4.0.1,
and file counts are pinned alongside finding counts for the first time. Counts
below are total non-invariant findings (severity-independent) — "advisory"
here denotes the non-gating report channel (every analyzer except invariants),
not a severity level. The 4.0.0
release also changed file discovery (gitignore-aware, below), so recall-protocol
and hhra-org lost files from the discovery set — a tool change, not a corpus
change.

**Gitignore-aware discovery — Spec 58 (v4.0.0).** Discovery now delegates to
`git ls-files --others --ignored` and prunes gitignored paths before the walk.
Neither corpus changed on disk: recall-protocol's `c007f6ed` ("park public
site", 2026-09-10) touched only `src/worker.ts` and `wrangler.toml`, and its
tracked file count is unchanged (2,418 before and after). The file-count drops
are the newly-pruned gitignored trees.

- recall-protocol **4,268 → 2,099 files** (−2,169) — verified exactly: the
  3.10.0 walk (no gitignore pruning) discovers 4,268, the 4.0.0+ walk 2,099.
  The pruned trees are gitignored dirs (`scripts/` outside its already-excluded
  `.cache`, `infra/`, `scraped/`, `snapshots/`, `.astro/`, `.claude/`, …). Its finding
  deltas are a mix of those files leaving analysis and the rule fixes below;
  the one-off decrements (off-scale −1, token-bypass −1, orphaned-nodes −1,
  accessibility −1) are findings on pruned files.
- hhra-org **760 → 757 files** (−3) — three gitignored files
  (`next-env.d.ts`, `data/`, `.claude/`) leave the discovery set.
- knex (474), primer-css (137), blitz (788), endless-guessing (87) — no
  gitignored source, unchanged.

**`styles/undefined-class` — 6eba841 (near-miss / not-found split).** "This class
doesn't exist" is no longer asserted when the style index merely failed to find
a definition. A near-miss of a defined class (edit distance ≤ 2) stays a finding;
everything else moves off the ladder to an `undefined-class-not-found` coverage
diagnostic. One-for-one on every corpus that had the rule:

- recall-protocol 47 → 2 (**−45**; 45 → `undefined-class-not-found` diagnostics).
- hhra-org 346 → 0 (**−346**; 346 → diagnostics).
- blitz 15 → 2 (**−13**; 13 → diagnostics).

**`data-access::loop-query` — 62e3997 + ea10e2a + 500584c #46/#51.** The rule now
discriminates query-compiler SQL construction from wrapper delegation, stops
suppressing loops that call local DB wrappers, suppresses intentional sequential
LLM pipelines, and dedups to one finding per loop rather than one per query:

- recall-protocol 290 → 193 (**−97**; part gitignore-prune, part the four fixes).
- hhra-org 18 → 7 (**−11**).
- knex 2 → 0 (**−2**).
- endless-guessing 3 → 5 (**+2** — ea10e2a removes the local-wrapper
  suppression, so two genuine N+1s a `db.*` wrapper call had hidden now fire).

**`dependency-graph::unreferenced-module` — 8dcb7c9 (exact alias resolution) +
bd1b3ec (package.json entry points).** The reachability reducer swapped the
basename/fuzzy matcher (which fabricated edges — blitz tested=350 against a truth
of 39) for `classifyImportSpecifier`, so an alias import creates a real edge and
a bare package import never fabricates a local one. A false-positive narrowing
*and* a completeness gain: basename collisions that hid real dead code surface,
while published entry points stay live.

- hhra-org 60 → 84 (**+24** — the two `HighRiskFiltersWrapper.tsx` files and
  three `constants.ts` files were hiding behind basename collisions; now dead).
- blitz 0 → 205 (**+205**). The largest single move in the re-pin, and not in the
  commit message (which documented only hhra and knex). The 205 are the
  monorepo's genuinely-unimported files that the fuzzy matcher had papered over:
  59 `packages/generator/templates/*` (template source, never imported — copied
  into generated apps), the `apps/*/src` and `integration-tests/*/src` sources
  imported only through the `@blitzjs/*` package name (which classifies `package`,
  never an internal edge — a monorepo gap, not dead code), and Next.js `pages/`
  route files the `app/api | pages/api` entry-point heuristic does not cover.
  This is the honest output of the exact resolver and a known limitation of
  `unreferenced-module` on workspace-package monorepos — recorded, not papered
  over.
- knex 0 → 2 → 0 (net **0**): 8dcb7c9 flagged `knex.mjs`/`knex.d.mts`; bd1b3ec
  then treated package.json `main`/`exports` facades as live and cleared them.

**`schema::unknown-table` — 9a93808 + 8c3509e.** Same-file create-and-drop tables
are self-contained fixtures, and knex query-builder reads count as reads:

- recall-protocol 10 → 2 (**−8**).
- knex 16 → 12 (**−4**).

**`data-access::sql-injection-risk` — 500584c #45 + a1b3579.** Manual
quote-doubling (`.replace(/'/g, "''")`) is defended but not provably safe, so it
now fires at `high` instead of reading as safe; the discriminator was tightened so
only a bare-quote → doubled-same-quote replacement reads as "escaped":

- recall-protocol 4 → 15 (**+11** — the quote-doubled interpolations that used to
  read as safe now fire at `high`).

**`schema::stale-table-reference` — new in 4.0.0, refined by 9a93808 / 500584c
#53.** A table referenced after it is dropped (a stale successor claim) is now
flagged, and successor resolution no longer over-claims:

- recall-protocol 0 → 19 (**+19** — the only corpus with dropped-table migrations
  still referenced downstream).

**`cross-domain::cross-domain/multi-table-write` — 500584c #52.** Wrapper-learned
helpers (`d1(sql, params)`) no longer bypass table extraction:

- recall-protocol 7 → 10 (**+3**).

**`cross-domain::cross-domain/written-never-read` — 8c3509e.** knex query-builder
reads are now recognized as reads:

- knex 1 → 0 (**−1**).

**`react::performance` — the 4.0.0 react rework (9d36cec).** The inline-`onClick`
and missing-list-key checks moved from a truncated string-context window to full
AST `jsxElementDetails`, so truncation no longer hides on-Click handlers far from
the component head. This is a 4.0.0 change that had not yet been re-pinned (these
tables were last measured 2026-09-15, before 4.0.0):

- blitz 9 → 37 (**+28** — 35 inline-`onClick` + 2 missing-list-key findings, all
  in test/template files: `apps/*/src/pages/index.tsx`,
  `packages/generator/templates/**`, `integration-tests/*`). Sampled and
  confirmed genuine; the "9" was the truncated-context undercount.

primer-css shows zero delta on every rule.

Re-pinned 2026-09-20 at 4.0.3. The `sql-injection-risk` parameterized-query
narrowing (fix `1ee1e54`) moved exactly one rule on exactly one corpus:

- `data-access::sql-injection-risk` 15 → 12 (recall-protocol). **−3** — three
  interpolations of a *static column-name list* (`.join(", ")` over a const array
  of string literals) are no longer flagged: `scrub-build-citation-markers.ts:62`
  (`PROSE_COLUMNS.join(", ")`) and `validate-atomic-gate-live.ts:43`/`:44`
  (`ABILITY_STATS.join(", ")` / `WEAPON_STATS.join(", ")`). Each joins a literal
  identifier list into a statement, not user data, so the new `isSafeJoin` guard
  clears them.

hhra-org, knex, primer-css, blitz, and endless-guessing show zero delta — none
interpolate a static column-name `.join()` that the old code still flagged
(knex's 5 are unchanged). recall-protocol's 12 survivors sampled and confirmed
genuine: dynamic value interpolation (`inspect-claims-table.ts` `${table}` /
`${sampleCols}`, `morning-triage.ts` `${a.build_id}`,
`backfill-strategy-heroes.ts` `${values}` built from row data) plus the
acknowledged quote-doubling FP (`reconcile-migration-ledger.ts`
`${table.replace(/'/g,"''")}` — documented `high` in the 4.0.1 pin, not cleared).
No genuine injection lost — a clean narrowing, not a weakening to zero.

Re-pinned 2026-09-24 (post-4.1.1, Spec 66 follow-up). Measured with
`scripts/measure-corpus-counts.ts` on the Spec 66 follow-up tree
(`CODE_AUDITOR_DATA_DIR=/tmp/ca-scratch-<corpus>-20260924-201906`, run 2026-09-24
20:19). Three classes of delta are folded in: the Spec 66 follow-up
dependency-graph fixes, the Spec 66 security-coverage fix, and drift that predates
this batch (Spec 62/63) but had never been re-pinned. Every delta is attributed;
one is a *defect*, not movement — flagged, not papered over.

### Spec 66 follow-up — dependency-graph rule fixes

**`dependency-graph::orphaned-nodes` — object-literal edge gap (fix #249).**
`clCollectFileReferences` walked call sites, JSX tags, and bare identifiers in
`arguments`/`array`, but not object-literal *values* — so a function wired up only
through an object literal (`{ hostname: isValidHostname }`, or the shorthand
`{ isValidHostname }` in a `FORMAT_VALIDATORS` table) had no reference edge and
read orphaned. The walk now captures `shorthand_property_identifier` and the
`value` field of a `pair` (not the key). Only orphaned-nodes moved; nothing else
reproduced differently.

- `dependency-graph::orphaned-nodes` 44 → 36 (blitz). **−8** — object-literal
  validator/format maps.
- `dependency-graph::orphaned-nodes` 7 → 2 (knex). **−5** — same cause.
- recall-protocol (23), hhra-org (4), primer-css (0) unchanged.

**`dependency-graph::circular-dependency` — same-file recursion vs module cycle
(fix #250).** The graph models *function-call* references, but `circular-dependency`
is a module-level concept (file A ⇄ file B). A cycle whose nodes all share one
file — a `validateAgainstSchema` ⇄ `checkArrayConstraints`, or a bare `dfs` calling
itself — is recursion, not a module cycle. `detectCycles` now drops a self-edge
(`neighbor === nodeId`) and any cycle that does not `spansMultipleFiles`. Only
circular-dependency moved:

- `dependency-graph::circular-dependency` 1 → 0 (recall-protocol, hhra-org, knex).
  **−1 each.** The recall finding (measured before the fix) aggregated 19 cycles
  — 10 *same-file* and 9 *cross-file* — all false positives, of two kinds:
  *same-file mutual recursion* (distinct functions in one file calling each other
  in a loop: workers/discord.ts `fetch → handleInteraction → deliverAnswer →
  callAnswer`, workers/stadium-monitor.ts `sendAlertEmail → fetch →
  runMonitorChecks → maybeEmitAlert`, workers/telemetry-digest.ts `aeQuery →
  fetch → runDigest → rollupDay`, manage.ts `GET → parseUserRef`, dev-log-bridge.ts
  `scheduleFlush → flush`) and *cross-file name collisions* (`parse` ⇄ `parse`
  between adherence.ts and judge.ts, `GET` ⇄ `GET` across unrelated API routes,
  `collectUploadKeys` ⇄ `collectUploadKeys` between `scripts/` and `src/ops/`).
  A bare `dfs` calling itself never produced a cycle: `clBuildReferences` already
  excludes the caller's own entity (`t.id !== e.id`), so a *lone* self-recursive
  function forms no edge. The cross-file collisions are the other case — a
  *pair* of same-named self-recursive functions, each calling its own bare name,
  resolved sideways to the sibling in the other file. `spansMultipleFiles` drops
  the same-file mutual recursion; the self-name skip in `clBuildReferences`
  drops the same-named cross-file collisions. Net −1 each.
- blitz's single `circular-dependency` **survives** because its cycles cross a
  file boundary with *differing* names, so neither fix drops them — but they are
  the same name-resolution-collision class as #254, not genuine module cycles:
  `build` ⇄ `buildCustomServer` (`next-commands.ts`'s `build` calls
  `esbuild.build` bound to a local `build`, which resolves sideways to
  `next-utils.ts`'s `buildCustomServer`), and the generator-template
  `__ModelNames__Page → New__ModelName__Page → Show__ModelName__Page` triples.
  The genuine same-file mutual recursion in auth-sessions.ts (`getSession` ⇄
  `getSessionKernel`, `getSession → createAnonymousSession → createNewSession`)
  is correctly dropped.

**`dependency-graph::unreferenced-module` — UNCHANGED (measured, not asserted).**
The pre-batch hypothesis was that the object-literal edge gap "inflated
unreferenced-module" (which contributed +114 on recall and +205 on blitz at
4.0.1). A before/after run — HEAD (edge gap present) vs. working tree (fix #249
in) — reproduced `unreferenced-module` **byte-identical** on both corpora:
recall-protocol 114 → 114, blitz 205 → 205. The reason is structural:
`unreferenced-module` is computed from *file-level import edges* (`importersOf`,
built from import/export/dynamic-import statements), not the function-call
reference graph that `clCollectFileReferences` feeds. So the edge-gap fix (which
only touches function-call edges) cannot move it. hhra-org 84, primer-css 1,
knex 0 are likewise unchanged. The +114 recall / +205 blitz gains already
attributed at 4.0.1 (Spec 58 alias resolution + package.json entry points) stand
— they were never an artifact of this gap.

### Spec 66 follow-up — security `clean` vs `notApplicable`

The three security rules (`command-injection-risk`,
`dynamic-require-of-project-path`, `unescaped-html-interpolation`) are
sink-scoped: each inspects a specific construct (a shell/process invocation, a
`require`/`import`, an HTML sink). Before, a corpus with no such construct read
`clean` — the tool's strongest claim — when the truth was the input was never
there. `securityInputApplicability` now folds per-file construct presence
(`shellProcessSeen`/`dynamicRequireSeen`/`htmlSinkSeen`) into applicability, so an
absent construct reads `notApplicable`, matching `missing-org-filter`'s
`clean`-must-mean-could-have-fired contract (Spec 54 B4). This is a **coverage
change, not a count change**: no `security::*` count moved on any corpus (the
corpora that fire them — recall 24, knex 1, blitz 1, endless-guessing 3 — contain
their construct).

### Un-re-pinned drift since 4.0.3 (pre-existing, surfaced now)

**`data-access::missing-org-filter` 0 → 9 → 68 (hhra-org).** The Spec 63 R3 provenance
fix (`f29e7a1`) made fluent ORM builder chains (kysely/drizzle/knex) resolve
their root receiver instead of dropping provenance at the first call boundary.
hhra-org's Drizzle queries touch `organization_id`-scoped tables; the resolver now
sees them, so the nine tenant-scoped queries without an org filter fire. Sampled:
genuine — the `organization_id` column is declared across hhra's schema
(`database/schema.ts`).

Superseded by Spec 69 R5: the full hhra-org `missing-org-filter` count is now
**68** — 71 before Fix 1, 70 after Fix 1 (`0385905`, one stray configured-column
FP), 68 after R3 (`c8b49ea`, the two unconditional builders). The split — 69
genuine + 2 false positives — and the per-file disposition are on record in
`spec69-r5-hhra-redisposition.md`; the five conditional (some-paths) cases are
pinned as must-fire fixtures in
`src/__tests__/spec69-r5-conditional-mustfire.spec.ts`. The pinned hhra-org table
below still shows 9 until the release re-pin (#338).

**`styles::styles/value-drift` — length over-fire RESOLVED (fix #253): color-only
routing.** The Spec 62 A4 fix (`41f39fa`) un-silenced value-drift by reading
`raw_value` in `isCategoricalByValues` (the index's `normalized_value` is
JSON-encoded, so the numeric/color regexes never matched and the rule skipped
*everything*). That was needed for colors — but it also un-silenced the non-color
exact-value path on *length* properties: `width`/`height`/`font-size`/`margin`/
`padding`/`gap`/etc. have raw values that start with a digit, so they classify
"not categorical" and `detectExactValueDrift` flagged every distinct length
(share < 5%) as "rare drift". A design system legitimately has dozens of distinct
widths; none of these is drift.

Fix #253 routes value-drift to colors only: `detectValueDrift` calls
`detectColorDrift` for color properties and leaves length-valued properties to
`off-scale` (which judges them against the *declared* scale, and reads
`notApplicable` when the project declares none — it must not guess a scale, Spec
55 R6). `detectExactValueDrift` was deleted. Re-measured fresh-index:

- `styles::styles/value-drift` 680 → 27 → **3** (recall). The 680 → 27 step (fix
  #253, **−653** length false findings) routed the rule to colors; the 27 → 3 step
  is Spec 67's pairwise ΔE76 rework. The remaining **3** are all genuine
  near-identical pairs, sampled in full: `#06121a`↔`#06131c` (ΔE 1.06, dark),
  `#637688`↔`#5f7488` (ΔE 1.59, mid-slate), `#cfe2ee`↔`#cfe0ef` (ΔE 1.82, light).
  The ~22 deliberately-different palette colors dropped out. Reported as a
  **range (2–3)** rather than a point: recall is one palette, and the light pair
  (1.82) sits nearest the JND threshold, so the two darker pairs are the
  unambiguous core and the third is the borderline member.
- `styles::styles/value-drift` 397 → 0 (primer-css). **−397** — all length.
- `styles::styles/value-drift` 5 → 0 (hhra-org). **−5** — all `font-size` length.
- `styles::styles/value-drift` 2 → 0 (blitz). **−2** — all length.

Net 1,081 false findings eliminated across the four corpora (1,057 length via #253,
plus 24 scarcity via Spec 67). The three tokenized-color corpora (primer-css,
hhra-org, blitz) now read 0 — correct, not dead: they reference colors through
`var(--…)` design tokens, so there is no raw color drift to flag. The synthetic
bench fixture (`bench/corpus/styles`) pins the pairwise boundary directly with raw
hex pairs: `#4e5568`↔`#4a5568` (ΔE 1.505) fires; `#535568`↔`#4a5568` (ΔE 3.446)
does not.

**`styles::*` — index-state-dependence (latent, not yet fixed).** The styles
analyzer queries the persistent `style_*` tables, and `insertSourceStyleFacts`
skips re-inserting a file on a *full* run when its `content_hash` matches the
stored row. That hash reflects the *source* extraction, not the *analyzer/collector
code version* — so a warm `node_modules/.cache/code-auditor/index.db` written by an
older build yields stale style data. (Pre-#253 this was measurable on hhra-org as
a warm-cache value-drift 2 vs a fresh-index 5; value-drift is now color-only and
reads 0 either way, so the example is historical. The staleness still applies to
the rules that read these tables today — off-scale/token-bypass.) All styles rules
(value-drift/off-scale/token-bypass), not just value-drift, read these tables. The
tables above use the fresh-index measure script (`CODE_AUDITOR_DATA_DIR=/tmp`) —
the only trustworthy number. The content-hash skip needs a code-version component,
or full runs must refresh styles unconditionally. Tracked as a follow-up task.

Re-pinned 2026-09-30 (Spec 68 §10/§15 + Spec 69). The tables above were last
measured at 4.1.1, before Spec 68 and Spec 69 landed. This re-pin folds in the
whole Spec 68 + Spec 69 window, and the total move is dominated by a **config
model change**, not a finding-count regression. Every delta is attributed to one
of four named causes; the reconciliation below is exact per corpus.

**Cause 1 — Spec 68 §10 config un-gating (`47a257c`, dominant).** "Config tunes,
never selects" deleted the on/off selector and made all 11 config-gated rules
unconditional. Five of them were `off-by-default` and therefore fired *zero* on
every corpus at the 4.1.1 pin; they now fire everywhere, which is most of the
jump:

| rule now unconditional | recall | hhra | knex | primer | blitz | endless |
| --- | --- | --- | --- | --- | --- | --- |
| documentation::parameter-documentation | 1,014 | 256 | 1 | 0 | 4 | 118 |
| documentation::return-documentation | 545 | 159 | 0 | 0 | 3 | 51 |
| dry::duplicate-string-literal | 374 | 237 | 517 | 1 | 55 | 30 |
| dry::duplicate-import | 58 | 15 | 1 | 2 | 44 | 26 |
| dry::dry/structural-similarity | 90 | 46 | 18 | 0 | 10 | 1 |
| **sum** | **2,081** | **713** | **537** | **3** | **116** | **226** |

**Cause 2 — Spec 68 §15 deletion sweep + #303.** `solid::solid/dependency-inversion`
and `dependency-graph::hub-nodes` are removed from the rule registry (no longer
declared). Their 4.1.1 counts leave the tables: dependency-inversion recall 3,
hhra 8, knex 12, blitz 11; hub-nodes recall 1, hhra 1, knex 1, blitz 1.

**Cause 3 — Spec 69 name-list deletion + four fixes (#377/#381/#376/#390).** The
`DB_RECEIVER_NAMES` name-list is deleted and replaced with declaration-resolution
(`handle`/`not-handle`/`unproven` disposition). The data-access / schema /
cross-domain movements this produces — `loop-query`, `too-many-queries`,
`unknown-table`, `stale-table-reference`, `read-never-written`,
`written-never-read`, `sql-injection-risk`, `table-naming-convention`,
`reserved-word`, `multi-table-write` — are attributed finding-by-finding in
`spec69-f2-rerun.md` and are not re-derived here.

**Cause 4 — Spec 69 R5.** `data-access::missing-org-filter` 9 → 68 on hhra-org
(the +59), fully attributed in `spec69-r5-hhra-redisposition.md`.

Two small named follow-ups also move one rule each:

- `data-access::unfiltered-query` recall-protocol 6 → 0 — Spec 68 disposition (a)
  (`09ccb63`, bare `DELETE` exempted) plus Spec 69 Fix 4 (`5fef1b0`, read half
  consumes Tier 3) retargeted the rule so its six remaining recall findings no
  longer match. The rule stays registered; it fires 0 on all six corpora.
- `schema-code::dynamic-sql-construction` hhra-org is re-homed to the `schema`
  analyzer (net zero on hhra; the rule moved, not the finding).

Per-corpus reconciliation (old total → new total, exact):

| corpus | 4.1.1 | new | Δ | Cause 1 | Cause 2 | other causes |
| --- | --- | --- | --- | --- | --- | --- |
| recall-protocol | 3,048 | 5,114 | +2,066 | +2,081 | −4 | −11 |
| hhra-org | 418 | 1,274 | +856 | +713 | −9 | +152 |
| knex | 100 | 613 | +513 | +537 | −13 | −11 |
| primer-css | 16 | 19 | +3 | +3 | 0 | 0 |
| blitz | 934 | 1,041 | +107 | +116 | −12 | +3 |
| endless-guessing | 25 | 256 | +231 | +226 | 0 | +5 |

The "other causes" column is the net of Causes 3+4 and the two follow-ups; its
per-rule composition is the Spec 69 diff already on record. No rule moved that is
not named by one of these causes.

**Re-pinned 2026-09-30 — Spec 69 R3 form-3 `this.<field>` resolution.** R3 teaches
the receiver-resolution instrument to resolve `this.env.DB` (through the class's
`extends Agent<Env>` → `Env` type-parameter heritage) and `this.ctx.storage.sql`
(through the Durable Object storage contract) to `handle`, instead of leaving
them `unproven` (→ cannot-fire). On recall-protocol this unblocks the
parameter-propagation path in the Durable Object sync/schema workers
(`src/agents/hero-data-agent.ts` calls `ensureHeroDataSchema(this.ctx.storage.sql)`
and `syncHeroDataFromD1(this.env.DB, this.ctx.storage.sql, …)`), so the three
rules that consume those resolved query sites now fire where they were previously
silent. +10, all genuine, sampled file-by-file:

- `data-access::loop-query` 211 → **216** (+5) — `src/agents/hero-data-sync.ts`
  lines 50/73/95/126/162: `sql.exec("DELETE …")` inside a loop where `sql` is the
  `this.ctx.storage.sql` parameter. Real N+1 in the sync worker.
- `cross-domain::cross-domain/written-never-read` 14 → **18** (+4) —
  `src/agents/hero-data-schema.ts` lines 24/31/40/61: `CREATE TABLE IF NOT EXISTS`
  for `powers` / `items` / `strategy_knowledge` / `popular_builds` — written, never
  SELECTed in the schema bootstrap.
- `cross-domain::cross-domain/multi-table-write` 8 → **9** (+1) —
  `src/agents/hero-data-sync.ts:124` writes 6 distinct tables in one function.

No other corpus moved: hhra-org 1,274, knex 613, primer-css 19, blitz 1,041 and
endless-guessing 256 all reproduce byte-identical to the prior pin. The five
"other causes" corpora keep their reconciliation cells unchanged (only the
recall-protocol `other causes` cell shifts −21 → −11 to absorb this +10).

### Documentation carve-out (§13/§14 — reported first and separately)

`parameter-documentation` and `return-documentation` fire unconditionally in
5.0.0 (the `documentation.requireParamDocs` / `requireReturnDocs` config gates
came off — §14). They are the **known consumer-facing volume**, not defects a
consumer dispositions, so §13.1 reports them separately rather than as part of
the advisory finding count. The per-corpus totals above *include* them; the real
split is:

| corpus | parameter-documentation | return-documentation | documentation subtotal | advisory (total − documentation) |
| --- | --- | --- | --- | --- |
| recall-protocol | 1,014 | 545 | 1,559 | 3,550 |
| hhra-org | 256 | 159 | 415 | 854 |
| knex | 1 | 0 | 1 | 605 |
| primer-css | 0 | 0 | 0 | 18 |
| blitz | 4 | 3 | 7 | 1,033 |
| endless-guessing | 118 | 51 | 169 | 89 |

No other documentation rule moved (§13.2): `function-documentation` /
`method-documentation` / `class-documentation` are byte-identical to their 4.x
pins on every corpus, and those three remain inside the advisory count (they were
never config-gated off).

### Rule × corpus matrix (§13)

The complete advisory rule × corpus matrix — every non-documentation rule as a
row, all six corpora as columns. `·` means the rule did not fire on that corpus.
The two documentation rules are in their own table (above), never inside a
corpus total. 54 advisory rules fire on at least one corpus; the two carve-out
rules are reported separately.

| analyzer::rule | recall-protocol | hhra-org | knex | primer-css | blitz | endless-guessing |
| --- | --- | --- | --- | --- | --- | --- |
| conventions::conventions/error-handling | 51 | · | · | · | · | · |
| conventions::conventions/export-shape | 1 | · | · | · | 1 | · |
| conventions::conventions/import-form | 5 | · | · | · | · | · |
| conventions::conventions/naming | 10 | 6 | · | · | 2 | · |
| conventions::conventions/usage-pair | 60 | 5 | · | · | · | · |
| cross-domain::cross-domain/multi-table-write | 9 | · | · | · | · | · |
| cross-domain::cross-domain/read-never-written | 16 | 19 | 2 | · | · | 2 |
| cross-domain::cross-domain/written-never-read | 18 | 2 | · | · | · | · |
| data-access::complex-query | 1 | · | · | · | · | · |
| data-access::hardcoded-connection | · | · | 16 | · | · | · |
| data-access::loop-query | 212 | 11 | 3 | · | 2 | 11 |
| data-access::missing-org-filter | · | 68 | · | · | · | · |
| data-access::sql-injection-risk | 11 | 10 | 4 | · | · | · |
| dependency-graph::circular-dependency | · | · | · | · | 1 | · |
| dependency-graph::orphaned-nodes | 23 | 4 | 2 | · | 35 | · |
| dependency-graph::unreferenced-module | 114 | 84 | · | 1 | 205 | · |
| documentation::class-documentation | 16 | 39 | · | · | 34 | · |
| documentation::function-documentation | 574 | 51 | · | 1 | 191 | · |
| documentation::method-documentation | 80 | 69 | · | · | 161 | · |
| dry::dry/duplicate | 6 | · | · | · | · | · |
| dry::dry/similar-expression | 21 | 5 | 1 | · | · | · |
| dry::dry/structural-similarity | 90 | 46 | 18 | · | 10 | 1 |
| dry::duplicate-import | 58 | 15 | 1 | 2 | 44 | 26 |
| dry::duplicate-string-literal | 374 | 237 | 517 | 1 | 55 | 30 |
| react::accessibility | 12 | 1 | · | · | · | · |
| react::complexity | 29 | 6 | · | · | · | · |
| react::performance | 95 | 57 | · | · | 37 | 12 |
| react::raw-element | 111 | · | · | · | 54 | · |
| schema-code::reserved-word | · | · | · | · | 7 | · |
| schema-code::table-naming-convention | · | 9 | · | · | · | · |
| schema-code::too-many-queries | 57 | 20 | · | · | · | · |
| schema::dynamic-sql-construction | · | 1 | · | · | · | · |
| schema::invalid-json | · | 1 | · | · | · | · |
| schema::stale-table-reference | 19 | 16 | · | · | · | · |
| schema::unknown-table | 2 | 33 | · | · | 7 | · |
| secrets::hardcoded-secret | · | · | 1 | · | 3 | · |
| security::command-injection-risk | 24 | · | 1 | · | · | · |
| security::dynamic-require-of-project-path | · | · | · | · | 1 | · |
| security::unescaped-html-interpolation | · | · | · | · | · | 3 |
| solid::function-length | 95 | 32 | 9 | · | 3 | 1 |
| solid::interface-size | 2 | · | 4 | · | · | · |
| solid::parameter-count | 11 | · | · | · | · | · |
| solid::solid/class-size | 2 | · | 15 | · | · | · |
| solid::solid/method-complexity | 33 | 7 | · | · | 1 | · |
| solid::solid/open-closed | · | · | 11 | · | · | · |
| styles::styles/declaration-set-similarity | 21 | · | · | · | 161 | · |
| styles::styles/mechanism-fragmentation | 52 | · | · | · | · | · |
| styles::styles/mechanism-mixing | 9 | · | · | · | · | · |
| styles::styles/off-scale | 758 | · | · | · | · | · |
| styles::styles/token-bypass | 455 | · | · | 1 | 16 | 3 |
| styles::styles/undefined-class | 2 | · | · | · | 2 | · |
| styles::styles/value-drift | 3 | · | · | · | · | · |
| styles::styles/z-index-singleton | 7 | · | · | 11 | · | · |
| styles::styles/z-index-sprawl | 1 | · | · | 1 | · | · |

---

## recall-protocol — 5,109 advisory findings (2,099 files)

| analyzer::rule | count |
| --- | --- |
| documentation::parameter-documentation | 1014 |
| styles::styles/off-scale | 758 |
| documentation::function-documentation | 574 |
| documentation::return-documentation | 545 |
| styles::styles/token-bypass | 455 |
| dry::duplicate-string-literal | 374 |
| data-access::loop-query | 212 |
| dependency-graph::unreferenced-module | 114 |
| react::raw-element | 111 |
| react::performance | 95 |
| solid::function-length | 95 |
| dry::dry/structural-similarity | 90 |
| documentation::method-documentation | 80 |
| conventions::conventions/usage-pair | 60 |
| dry::duplicate-import | 58 |
| schema-code::too-many-queries | 57 |
| styles::styles/mechanism-fragmentation | 52 |
| conventions::conventions/error-handling | 51 |
| solid::solid/method-complexity | 33 |
| react::complexity | 29 |
| security::command-injection-risk | 24 |
| dependency-graph::orphaned-nodes | 23 |
| dry::dry/similar-expression | 21 |
| styles::styles/declaration-set-similarity | 21 |
| schema::stale-table-reference | 19 |
| cross-domain::cross-domain/read-never-written | 16 |
| documentation::class-documentation | 16 |
| cross-domain::cross-domain/written-never-read | 18 |
| react::accessibility | 12 |
| data-access::sql-injection-risk | 11 |
| solid::parameter-count | 11 |
| conventions::conventions/naming | 10 |
| styles::styles/mechanism-mixing | 9 |
| cross-domain::cross-domain/multi-table-write | 9 |
| styles::styles/z-index-singleton | 7 |
| dry::dry/duplicate | 6 |
| conventions::conventions/import-form | 5 |
| styles::styles/value-drift | 3 (range 2–3 — all three genuine pairs; Spec 67) |
| schema::unknown-table | 2 |
| solid::solid/class-size | 2 |
| solid::interface-size | 2 |
| styles::styles/undefined-class | 2 |
| conventions::conventions/export-shape | 1 |
| data-access::complex-query | 1 |
| styles::styles/z-index-sprawl | 1 |

## hhra-org — 1,269 advisory findings (757 files)

| analyzer::rule | count |
| --- | --- |
| documentation::parameter-documentation | 256 |
| dry::duplicate-string-literal | 237 |
| documentation::return-documentation | 159 |
| dependency-graph::unreferenced-module | 84 |
| documentation::method-documentation | 69 |
| data-access::missing-org-filter | 68 |
| react::performance | 57 |
| documentation::function-documentation | 51 |
| dry::dry/structural-similarity | 46 |
| documentation::class-documentation | 39 |
| schema::unknown-table | 33 |
| solid::function-length | 32 |
| schema-code::too-many-queries | 20 |
| cross-domain::cross-domain/read-never-written | 19 |
| schema::stale-table-reference | 16 |
| dry::duplicate-import | 15 |
| data-access::sql-injection-risk | 10 |
| data-access::loop-query | 11 |
| schema-code::table-naming-convention | 9 |
| solid::solid/method-complexity | 7 |
| conventions::conventions/naming | 6 |
| react::complexity | 6 |
| conventions::conventions/usage-pair | 5 |
| dry::dry/similar-expression | 5 |
| dependency-graph::orphaned-nodes | 4 |
| cross-domain::cross-domain/written-never-read | 2 |
| react::accessibility | 1 |
| schema::invalid-json | 1 |
| schema::dynamic-sql-construction | 1 |

## knex — 606 advisory findings (474 files)

| analyzer::rule | count |
| --- | --- |
| dry::duplicate-string-literal | 517 |
| dry::dry/structural-similarity | 18 |
| data-access::hardcoded-connection | 16 |
| solid::solid/class-size | 15 |
| solid::solid/open-closed | 11 |
| solid::function-length | 9 |
| data-access::sql-injection-risk | 4 |
| solid::interface-size | 4 |
| data-access::loop-query | 3 |
| cross-domain::cross-domain/read-never-written | 2 |
| dependency-graph::orphaned-nodes | 2 |
| documentation::parameter-documentation | 1 |
| dry::duplicate-import | 1 |
| dry::dry/similar-expression | 1 |
| secrets::hardcoded-secret | 1 |
| security::command-injection-risk | 1 |

## primer-css — 18 advisory findings (137 files)

| analyzer::rule | count |
| --- | --- |
| styles::styles/z-index-singleton | 11 |
| dry::duplicate-import | 2 |
| dependency-graph::unreferenced-module | 1 |
| documentation::function-documentation | 1 |
| dry::duplicate-string-literal | 1 |
| styles::styles/token-bypass | 1 |
| styles::styles/z-index-sprawl | 1 |

## blitz — 1,040 advisory findings (788 files)

| analyzer::rule | count |
| --- | --- |
| dependency-graph::unreferenced-module | 205 |
| documentation::function-documentation | 191 |
| documentation::method-documentation | 161 |
| styles::styles/declaration-set-similarity | 161 |
| dry::duplicate-string-literal | 55 |
| react::raw-element | 54 |
| dry::duplicate-import | 44 |
| react::performance | 37 |
| dependency-graph::orphaned-nodes | 35 |
| documentation::class-documentation | 34 |
| styles::styles/token-bypass | 16 |
| dry::dry/structural-similarity | 10 |
| schema::unknown-table | 7 |
| schema-code::reserved-word | 7 |
| documentation::parameter-documentation | 4 |
| documentation::return-documentation | 3 |
| secrets::hardcoded-secret | 3 |
| solid::function-length | 3 |
| conventions::conventions/naming | 2 |
| data-access::loop-query | 2 |
| styles::styles/undefined-class | 2 |
| conventions::conventions/export-shape | 1 |
| dependency-graph::circular-dependency | 1 |
| security::dynamic-require-of-project-path | 1 |
| solid::solid/method-complexity | 1 |

## endless-guessing — 258 advisory findings (89 files)

| analyzer::rule | count |
| --- | --- |
| documentation::parameter-documentation | 118 |
| documentation::return-documentation | 51 |
| dry::duplicate-string-literal | 30 |
| dry::duplicate-import | 26 |
| react::performance | 12 |
| data-access::loop-query | 11 |
| security::unescaped-html-interpolation | 3 |
| styles::styles/token-bypass | 3 |
| cross-domain::cross-domain/read-never-written | 2 |
| dry::dry/structural-similarity | 1 |
| solid::function-length | 1 |

---

**Re-pinned 2026-10-01 — Part 1/2 seam work + #408 test/spec DDL scoping.** Four
deltas across the six corpora; each is attributed to a named cause below, and no
other rule moved on any corpus. The three unchanged corpora (hhra-org 1,274,
primer-css 19, blitz 1,041) reproduce byte-identical to the prior pin.

**SHA pinning (new — the drift guard).** Each corpus's baseline now records the
commit SHA it was measured at, and `scripts/measure-corpus-counts.ts` checks the
corpus's current HEAD against that pin on every run. A corpus that has moved
reports `⚠ CORPUS DRIFT: corpus at <sha>, baseline pinned at <sha>` instead of a
bare finding-count delta — drift then means the corpus changed, not the tool. The
machine-checked pins live in `specs/corpus-pins.json`; this table is the
human-readable copy:

| corpus | pinned SHA |
| --- | --- |
| recall-protocol | `c007f6ed29c06fede6bdb6edd4d6bf8c35eb346e` |
| hhra-org | `56bb7c877dd84bb224c9f57714a64b183ca17c9b` |
| knex | `e25d54bcb707714a17f5a5744eba5c4246bb4d1d` |
| primer-css | `48826969ac851a46c4efc514db39b845f4f2cc39` |
| blitz | `b18f81873e641934043f791fec06e22f5fe5a86e` |
| endless-guessing | `c88eb44a83fe43dedffe8a4e15b7b9c31797f5d2` |

Cause C below is the first pin to pay for itself: endless-guessing's `c88eb44`
drift had to be reconstructed after the fact (the 39-minute post-pin move). From
here, a re-measure against a moved corpus surfaces the SHA at measure time.

**Cause A — `data-access::loop-query` recall-protocol 216 → 215 (−1), attribution
corrected.** This −1 was originally attributed to Part 1's handle-identification
seam (#425), but that attribution is unsupported. Part 1 landed as a structural
seam change — verdict types, `combineVerdicts`, `EVIDENCE_SOURCES`,
`identifyHandle`, `RESOLUTION_IMPLEMENTATIONS` — and was reported with **no corpus
measurement**: its own summary lists the `handleIdentification.spec.ts` tests
green, nothing else. There was no Part 1 measurement for the −1 to appear in, so
the −1 was attributed to Part 1 by elimination, not observation. The real cause is
the loop-query discriminator rewrite in the same window (#406.3/#422, prepare-based
discriminator) plus the #423/#424 un-suppress work, which moved the 216 findings
net −1. The exact site was not diffed before this re-pin — the gap the SHA pinning
below exists to close: a corpus whose HEAD moved is now reported as drift, and a
finding-count delta with no named cause stays visible rather than being folded into
a seam that was never measured.

**Cause B — #408 test/spec DDL scoping (Block 2).** `schema::unknown-table` knex
1 → **10** (+9). `replayDdlDeclarations` now filters `isTestOrSpecPath` files out
of the DDL replay (the stale-table-reference fix: a `DROP TABLE users` in a
`.spec.ts` must not mark the production table dropped). The side effect on knex —
a library whose `users` table exists only as a test fixture (`create table "users"`
assertion strings in `test/unit/schema-builder/*.js`) — is that `users` drops out
of the known-table set, so the `users` references in
`test-tsd/tsd-tests1.test-d.ts` / `tsd-tests8.test-d.ts` now fire. The ten current
findings are `users`×9 + `articles`×1, all in those two type-definition test
files; `articles` is declared in no knex DDL, so it reads as unknown independent
of this scoping. **Flagged, not silently accepted:** the nine `users` findings are
illustrative type-parameter tables in type-definition test files (`.test-d.ts`),
not production schema defects — a named consequence of #408's scoping (correct
for the stale-table-reference case) surfacing as `unknown-table` noise on a
test-only corpus. A candidate follow-up is a `.test-d.ts` type-test carve-out if
that noise is unwanted, mirroring #408's own test-file scoping.

**Cause C — corpus drift (endless-guessing `c88eb44`).** `data-access::loop-query`
9 → **11** (+2), `cross-domain::cross-domain/written-never-read` 1 → **0** (−1),
`cross-domain::cross-domain/read-never-written` 0 → **2** (+2); total 256 → **259**
(+3). endless-guessing's own code moved after the 09-30 pin: `c88eb44` ("Atomic
metrics, serving params, role coverage, judge thresholds") landed 2026-09-30
16:03:15 — 39 minutes after the pin's mtime (15:23:48). The three findings are the
corpus moving under the tool, not a tool change: two new loop-query N+1s and a
read/write reclassification in the newly-landed code.

---

**Re-pinned — current working tree (post Part 1–5 + S5a–e handle-identification
seam).** Net −28 across the six corpora from the 2026-10-01 pin, every movement
attributed to one of three named causes; no other rule moved, and **no corpus SHA
drifted** (all six pins still match — this is tool movement, not corpus movement).
New totals: recall-protocol 5,109 (−4), hhra-org 1,269 (−5), knex 606 (−16),
primer-css 18 (−1), blitz 1,040 (−1), endless-guessing 258 (−1).

**Cause 1 — `tight-coupling` pairwise rewrite (−6).** `dependency-graph::tight-coupling`
1 → **0** on all six corpora. The metric was rewritten from a single-cluster
*cohesion* measure (`internalEdges / incidentEdges`, which inverted the concept and
flagged every well-factored package) to a *pairwise coupling* measure —
`cross / (cross + within)` per cluster pair, both directions required, ≥3 cross
edges, >0.7 threshold (spec70-worklist.md §4). The six findings were the
cohesion over-fire, one per corpus; none survives the pairwise guards. The
`DependencyGraphBuilder.spec.ts` tests pin the new shape (single cluster → not
coupled; <3 cross edges → not coupled; one-directional fan-in → not coupled).

**Cause 2 — `.test-d.ts` predicate widening (−15, knex only).**
`isTestOrSpecPath` gained the `*.test-d.ts` / `*.test-d.tsx` clause (the standard
`tsd` type-definition test extension — a distinct clause, not folded into
`*.test.*`, because `.test-d.` has a hyphen where the generic pattern needs a dot).
This is the "candidate follow-up" the 2026-10-01 Cause B note flagged, now
implemented:
- `schema::unknown-table` knex 10 → **0** (−10) — the `users`×9 + `articles`×1
  findings were all in `test-tsd/tsd-tests1.test-d.ts` / `tsd-tests8.test-d.ts`.
- `schema-code::too-many-queries` knex 5 → **0** (−5) — same two files.

The widening is a no-op on recall-protocol and hhra-org: their only `.test-d.ts`
files live under `node_modules/`, which file discovery never scans, so the
predicate could not move their counts.

**Cause 3 — handle-identification seam precision (−7).** The `DB_CALL_METHODS`
name-list candidacy was retired in favor of the receiver-resolution seam
(Spec 69 §10, Part 1–5 + S5a–e). Two rules net-dropped, all over-fire the
name-list admitted by method name and the resolver now proves is a non-handle:
- `data-access::sql-injection-risk` hhra-org 13 → **10** (−3) — `isDBProvenanced`
  no longer consults `DB_CALL_METHODS`.
- `data-access::loop-query` recall-protocol 215 → **212** (−3), hhra-org 12 →
  **11** (−1) — the same provenance tightening.

Each of the 28 is a precision gain (over-fire removed), not a recovered finding
or a newly-introduced silent surface. The two documentation rules
(`parameter-documentation` / `return-documentation`) are byte-identical to the
prior pin on every corpus.

---

## Spec 61 — `security` analyzer (additive, not movement)

Spec 61 adds a `security` analyzer with three rules (`command-injection-risk`,
`dynamic-require-of-project-path`, `unescaped-html-interpolation`). It is a *new*
analyzer, so its findings are additive: they appear as `security::*` rows that did
not exist in any prior baseline. None of the per-corpus tables above changed a
single existing `analyzer::rule` count — the Spec 61 guard (acceptance criterion 13).

Additive counts measured via `scripts/measure-corpus-counts.ts` against the post-Spec-60 baseline:

| corpus | `security::` findings (breakdown) |
| --- | --- |
| recall-protocol | 24 (`command-injection-risk` 24) |
| hhra-org | 0 |
| knex | 1 (`command-injection-risk` 1) |
| blitz | 1 (`dynamic-require-of-project-path` 1) |
| endless-guessing | 3 (`unescaped-html-interpolation` 3) |
| primer-css | 0 |

`unescaped-html-interpolation` was re-pinned after its trigger was rewritten from a
text heuristic ("template contains an HTML tag") to a flow computation ("template's
value reaches an HTML sink — `res.send` / `res.write` / `document.write` /
`insertAdjacentHTML`, or an `innerHTML` / `outerHTML` assignment"). The text trigger
fired 77 false positives across the corpora (recall-protocol 58, hhra-org 15,
endless-guessing 4): HTML-shaped template strings that reach no sink — React
components, messages, and email bodies rendered through safe channels. The flow
trigger fires zero on every corpus; the only HTML sinks in any corpus are a React
`dangerouslySetInnerHTML` over a static icon map (not a template literal) and
Playwright `.innerHTML()` *reads* in test files. `command-injection-risk` (24 / 1)
and `dynamic-require-of-project-path` (1) are unchanged — this re-pin touches only
the `unescaped-html-interpolation` trigger, which is the Spec 61 criterion-15 fix.

**Sink-set completion (4.1.0).** The table above was re-measured after the HTML
sink set was completed (Spec 61 R6 item 3): the six-sink flow computation gained
the remaining injection points — `setHTMLUnsafe`, Vue `v-html`, the jQuery/Hono
`.html(x)` setter, and React `dangerouslySetInnerHTML` (both the `{ __html: … }`
key and the JSX attribute). The only corpus delta is `endless-guessing` 0 → **3**
(`unescaped-html-interpolation` 3), surfaced by the newly-recognized Hono
`c.html(…)` sink in `src/worker/ssr/leaderboard.tsx` and `archive.tsx`. All three
are the rule's documented member-expression-without-type-analysis profile, not
exploitable XSS: `e.rank` / `e.score` are numeric fields (no markup), and
`opts.body` is a pre-built HTML fragment whose only free-text source (`q.body`) is
already `esc()`-wrapped inside it. Every other corpus's `security::` count is
byte-identical to the pre-completion table, so completing the sink set is a
one-corpus additive delta, not a reclassification of existing findings.

A future baseline re-pin should treat these rows as a *new analyzer section*, never
as a delta against the pre-Spec-61 advisory rows.

**Folded 2026-09-24.** The post-4.1.1 re-pin (above) folds the `security::*` rows
into the per-corpus tables, so each table's total now includes security. The counts
are unchanged from this section — recall 24, knex 1, blitz 1, endless-guessing 3,
hhra-org 0, primer-css 0 — and every corpus that fires a security rule contains
its trigger construct, so the Spec 66 `clean`→`notApplicable` coverage fix moves
no count.

---

## Spec 60 — test coverage & size distributions (reporting-only)

Re-pinned 2026-09-19. Spec 60 (R1 test coverage, R2 size distributions, R3
dead-and-duplicated) is reporting-only: it introduces no new findings and moves no
existing rule's count. The figures below are new metadata, pinned here so a future
delta can be attributed to a named cause. Two of them supersede numbers the Spec 59
target table carried, because that table predated two changes — alias-aware import
resolution and a defined size-sample population.

### R1 — tested / untested-live / untested-dead (file-level import edges)

`tested` = a non-test module imported by ≥1 test file. `untested-live` = imported, but
by no test file. `untested-dead` = imported by nothing and not a framework entry point;
reported post-exception with the pre-exception count and the entry-point drop.

**Why these moved from the Spec 59 targets:** the Spec 59 numbers were measured with a
pre-alias-aware resolver, which dropped `@/`-style import edges. The current `importersOf`
resolves path aliases, so more import edges resolve — `tested` rises and the dead bucket
shrinks. Proof on hhra-org: its three `tested` modules (`database/schema.ts`,
`database/services/app-db/index.ts`, `lib/utils/organizationFilters.ts`) are all imported
by `tests/unit/organization-isolation.test.ts` via `@/` aliases, which the old resolver
could not see — hence Spec 59's "tested 0".

| corpus | tested | untested-live | untested-dead (post) | dead pre-exception | entry-point drop | total |
| --- | --- | --- | --- | --- | --- | --- |
| endless-guessing | 16 | 47 | 0 | 4 | 4 | 63 |
| knex | 48 | 117 | 23 | 35 | 12 | 188 |
| blitz | 41 | 317 | 253 | 385 | 132 | 611 |
| hhra-org | 3 | 480 | 87 | 211 | 124 | 570 |
| recall-protocol | 92 | 1002 | 196 | 656 | 460 | 1290 |

### R2 — size distributions (population pinned)

Five measures are reported per run (`metadata.sizeDistributions`): function-length,
parameter-count, complexity, class-size, interface-size. The function-like measures are
pinned to **named functions + methods, anonymous excluded** — an inline callback
(`items.map(x => …)`) or an IIFE has no stable identity and is overwhelmingly trivial
(cyclomatic complexity 1), so it is not counted; a variable-assigned arrow
(`const f = () => …`) is named by its variable and is counted. `class-size` counts all
classes; `interface-size` counts all interfaces. Each distribution carries its
`population` string and `count`, so the denominator is defined.

**Why these moved from the Spec 59 targets:** the Spec 59 complexity medians were
measured on an undefined function set — whether anonymous and method functions were
included was never stated, so the denominator had no fixed meaning. Pinning the
population reproduces the Spec 59 medians on four of five corpora (endless-guessing 2,
knex 1, blitz 2, recall-protocol 3 — all exact). The residual differences (hhra-org
median 3 vs 2; max consistently ~+4…+13) are the pre-existing `adapter.getComplexity`
cyclomatic formula and corpus drift, not a population ambiguity.

**complexity** (cyclomatic complexity, named functions + methods):

| corpus | median | p95 | max | n |
| --- | --- | --- | --- | --- |
| endless-guessing | 2 | 12 | 27 | 215 |
| knex | 1 | 8 | 39 | 1492 |
| blitz | 2 | 11 | 170 | 792 |
| hhra-org | 3 | 17 | 239 | 1286 |
| recall-protocol | 3 | 19 | 166 | 5817 |

The other four measures report under the same pinned population — function-length and
parameter-count share the named-functions+methods set; class-size and interface-size
count all classes/interfaces. Their full figures live in `metadata.sizeDistributions`.

---

## Re-measure at pinned read-only clones (2026-10-11) — phase-model surface

This run restores the three drifted corpora to their pinned SHAs as **read-only,
detached clones** (`/Users/ben/playground/corpus-readonly/{recall-protocol,hhra-org,endless-guessing}`)
and re-measures all six against HEAD `859d385` — the phase-model-sole-surface build
(Spec 68 §3.2 / Spec 70: the legacy receiver-resolution path is deleted). The previous
pin (`ccf8a39`, 2026-10-01) predates that migration, so this is the first measurement
of the migrated surface. Two independent causes move the numbers; each is named below.

### Mechanism — read-only clones, never a working-tree reset

The three corpora whose checkouts had drifted were re-cloned at their pins and detached,
not re-pinned and not reset in place:

- recall-protocol → `c007f6ed` (content `877aebb2…`)
- hhra-org → `56bb7c87` (content `55045b31…`)
- endless-guessing → `4a0f2792` (content `9ad5bc5a…`)

The existing checkouts under `/Users/ben/playground/` were **not touched**. A corpus
measurement is never a reason to clean someone's working tree — the clones are the
measurement surface, and the pins in `corpus-pins.json` are unchanged. knex / primer-css
/ blitz checkouts were already at their pins and were measured in place.

### Cause A — corpus drift (the three re-cloned corpora changed file counts)

Re-cloning at the pinned SHA (rather than the drifted checkout the previous pin was
measured against) changed the file set on exactly the three re-cloned corpora, and on
none of the others:

| corpus | files (prior pin) | files (this run) | Δ |
| --- | --- | --- | --- |
| recall-protocol | 2,099 | 2,095 | −4 |
| hhra-org | 757 | 696 | −61 |
| endless-guessing | 89 | 99 | +10 |
| knex | 474 | 474 | 0 |
| primer-css | 137 | 137 | 0 |
| blitz | 788 | 788 | 0 |

hhra-org's −61 is the largest corpus movement: the prior pin's `1,269 findings` was
measured against a checkout carrying 61 files the pinned SHA `56bb7c87` does not have.
Most of hhra-org's finding delta below is this drift, not a tool change.

### Cause B — phase-model migration (tool movement)

The Spec 68/70 migration re-emitted every finding through the phase model
(`migrated: 97` rules). It moved several rule counts across the corpora, dominated by
one headline item:

- **`styles::styles/undefined-class` recall-protocol 2 → 304 (+302).** The Spec 68 §3.2
  migration (`9bde777`) added the `markup` text-only producer (`.astro`/`.vue`/`.svelte`/
  `.html`) so component files keep their style-declarations fact through the phase model.
  The legacy path read markup classes via regex and reported near-miss typos against a
  resolver that the Tailwind probe had effectively disabled on recall (hence the legacy
  "2"). The phase-model path now resolves and near-miss-suggests the full markup class
  surface. **This is the single largest movement in the corpus and is recorded as a
  migrated-surface effect, not a precision win** — it is flagged for follow-up review
  rather than silently accepted. *Disposition below ("Disposition — …").*
- **knex `cross-domain::read-never-written` 2 → 14 (+12)** and the appearance of
  `table-naming-convention` (0 → 6), `too-many-queries` (0 → 3), `reserved-word` (0 → 2)
  — schema/cross-domain facts now flow through the phase model where the legacy path
  dropped them.
- **`data-access::loop-query` recall 212 → 178 (−34), `schema-code::too-many-queries`
  recall 57 → 78 (+21)** — receiver-provenance and schema-code tightening (the
  handle-identification seam, `0dc8dfc` / `25e8bde`).
- **blitz `schema::unknown-table` 7 → 0 (−7)** — the `.test-d.ts` test-file scoping now
  applies on blitz's type-test fixtures.

### Disposition — `styles/undefined-class` recall-protocol +302 (sampled 2026-10-11)

The +302 was flagged above for follow-up. Sampled, not flagged: the phase-model audit
was re-run against the pinned clone (`c007f6ed`) and all 304 `styles/undefined-class`
findings dumped to their `file:line` + message. **Verdict: the new surface is *admitting
classes it cannot prove*, not surfacing real undefined classes. Zero of the 304 are real
undefined classes.**

Every one of the 304 is a legitimate Tailwind utility / theme-token / component class.
The distinct-class histogram is unambiguous (nothing but Tailwind + custom classes):

```
 92 font-bold   44 p-4   35 p-3   13 p-6   10 p-5   10 h-8    8 p-2
  7 right-0      7 p-0    6 left-0  5 w-8    5 sticky  5 pl-3   4 pl-4
  4 md:p-6       4 h-5    3 w-5    3 pl-5   3 lg:sticky       3 bg-ow-orange
 … (pl-8, p-8, md:p-4, right-2, left-3, grow, contents, bg-primary,
    first-letter:font-display, frost, fp-footer__col, …) — 45 distinct classes total
```

`font-bold`, `p-4`, `sticky`, `left-0`, `grow`, `contents` are core Tailwind utilities;
`bg-ow-orange` / `bg-primary` / `first-letter:font-display` are `@theme` tokens
(`--color-ow-orange` `global.css:54`, `--color-primary` `:669`, `--font-display` `:101`);
`fp-footer__col` is a BEM component class defined in `PrismFooter.astro:126`'s `<style>`
block. All are defined and used correctly in the corpus.

**Root cause — two layers, both in the resolver, neither in the markup producer:**

1. **The Tailwind expander is inited with no project root.** `undefinedClassRule.analyze`
   calls `expander.init({ projectRoot: undefined, useProjectConfig: true, … })`
   (`src/phase/rules/styles.ts:1132`). With no root and no `tailwind.config.js` — recall-protocol
   is **Tailwind v4**, configured CSS-first via `@import "tailwindcss"` + `@theme` in
   `src/styles/global.css`, no `tailwind.config.js` — `expander.resolve("p-4")` returns
   `valid: false` for *every* utility. The markup producer faithfully extracted the right
   classes; the rule just cannot prove them valid, so it falls through to the suggester.

2. **The near-miss suggester garbage-matches a polluted `defined-classes` catalog.**
   `defined-classes` includes single-letter fragments split out of compound selectors in
   embedded `<style>` blocks (e.g. `RpMark.astro:111` `.rp-letters .p` → a "defined class"
   named `p`). Edit distance ≤ 2 then maps every utility to a fragment: `p-4` → `p`,
   `h-8` → `8`, `pl-8` → `plan`, `sticky` → `tick`, `left-0` → `left`,
   `font-bold` → `font-body`. These suggestions are noise, not near-miss typos.

The legacy "2" was the *more accurate* surface: the legacy resolver's Tailwind probe was
disabled on recall, so it reported only the two genuine near-miss typos against custom
classes and routed everything else to `undefined-class-not-found`. The phase-model path
drops the `undefined-class-not-found` diagnostic (Spec 68 §15) and instead force-fits the
unprovable classes through the near-miss ladder.

**Recommendation (not implemented — this is a disposition):** stop near-miss-suggesting
a class when the expander has no config to validate against. Concretely, in priority
order: (a) pass `projectRoot` through `ctx` and read Tailwind v4 CSS-first `@theme` /
`@import` config so real utilities resolve `valid`; or (b) when the expander is unproven
(no root, no config, no compile-probe), treat Tailwind-utility-shaped tokens
(`<prefix>-<scale>` / known core utilities) as unprovable and emit them as an
`undefined-class-not-found`-style coverage diagnostic, not a `severe` finding. Either
removes the 302-noise without touching the markup producer — the producer is correct;
the resolver's confidence accounting is the defect.

### Three-rule dispositions (the rules this re-measure was asked to settle)

1. **`orphaned-nodes` is already per-node — no fix needed.** Both emission paths
   (`phase/rules/dependencyGraph.ts` and `pipelineAdapters.ts`) already emit one finding
   per orphaned node, each located at its own file/line/symbol; the template `{node}`
   renders one name per finding. The premise "emits one finding carrying a count" is
   contradicted by the code: blitz is **35** (not 1) in both the prior pin and this run.
   The only delta is recall-protocol 23 → **24** (+1), a single orphan surfacing through
   the migrated surface.

2. **`styles/…token-bypass` — the `--` guard is exact; no divergence exists.** The guard
   `property.startsWith('--')` (custom-property *definition* sites) agrees with the
   var()-*reference* detection on all six corpora. recall-protocol's 25 `.astro` files use
   `var(--foo)` references, never `--x: value` definition sites inline in markup (63
   `var(--` occurrences, 0 `style="--foo:`); the theoretical markup-inline
   `style="--x: v"` case is unexercised. The recall count 455 → 442 (−13) is the markup
   producer change, not the guard.

3. **`unreferenced-module` overclaim confirmed (semantic, not a count change).** A module
   reachable *only* through a computed specifier (`import(someVar)`, `require(filepath)`)
   produces no import edge (`clCollectFileInfo` routes computed specifiers to
   `unresolvedDynamicImports`, never `imports`), so `importersOf` is empty and the module
   is flagged dead with **no exclusion**. The `unresolved-dynamic-import` coverage
   diagnostic that would disclose this is emitted **only in the legacy path**
   (`pipelineAdapters.ts`), and is dropped entirely by the phase model (this run reports
   zero such diagnostics). The unreferenced-module *counts* are unchanged (recall 114,
   hhra 84, blitz 205, primer 1), so the defect is a wording/assertion gap — the rule
   asserts "dead" where it can only prove "no resolved importer" — not a finding-count
   movement.

### Fresh per-corpus counts (this run)

**recall-protocol — 5,373 advisory findings (2,095 files)**

| analyzer::rule | count |
| --- | --- |
| documentation::parameter-documentation | 1014 |
| styles::styles/off-scale | 759 |
| documentation::function-documentation | 574 |
| documentation::return-documentation | 545 |
| styles::styles/token-bypass | 442 |
| dry::duplicate-string-literal | 371 |
| styles::styles/undefined-class | 304 |
| data-access::loop-query | 178 |
| dependency-graph::unreferenced-module | 114 |
| react::raw-element | 111 |
| react::performance | 95 |
| solid::function-length | 95 |
| dry::dry/structural-similarity | 90 |
| documentation::method-documentation | 80 |
| schema-code::too-many-queries | 78 |
| conventions::conventions/usage-pair | 60 |
| dry::duplicate-import | 58 |
| styles::styles/mechanism-fragmentation | 52 |
| conventions::conventions/error-handling | 51 |
| solid::solid/method-complexity | 33 |
| react::complexity | 29 |
| dependency-graph::orphaned-nodes | 24 |
| security::command-injection-risk | 22 |
| dry::dry/similar-expression | 21 |
| styles::styles/declaration-set-similarity | 21 |
| schema::stale-table-reference | 17 |
| documentation::class-documentation | 16 |
| cross-domain::cross-domain/written-never-read | 14 |
| data-access::sql-injection-risk | 13 |
| cross-domain::cross-domain/read-never-written | 12 |
| react::accessibility | 12 |
| cross-domain::cross-domain/multi-table-write | 11 |
| solid::parameter-count | 11 |
| conventions::conventions/naming | 10 |
| styles::styles/mechanism-mixing | 9 |
| styles::styles/z-index-singleton | 7 |
| dry::dry/duplicate | 6 |
| conventions::conventions/import-form | 5 |
| styles::styles/value-drift | 3 |
| solid::solid/class-size | 2 |
| solid::interface-size | 2 |
| conventions::conventions/export-shape | 1 |
| styles::styles/z-index-sprawl | 1 |

**hhra-org — 1,126 advisory findings (696 files)**

| analyzer::rule | count |
| --- | --- |
| documentation::parameter-documentation | 239 |
| dry::duplicate-string-literal | 235 |
| documentation::return-documentation | 148 |
| dependency-graph::unreferenced-module | 84 |
| documentation::method-documentation | 69 |
| react::performance | 57 |
| documentation::function-documentation | 48 |
| dry::dry/structural-similarity | 47 |
| documentation::class-documentation | 39 |
| solid::function-length | 32 |
| schema-code::too-many-queries | 25 |
| cross-domain::cross-domain/read-never-written | 15 |
| dry::duplicate-import | 15 |
| data-access::loop-query | 13 |
| schema-code::table-naming-convention | 12 |
| data-access::sql-injection-risk | 10 |
| conventions::conventions/naming | 6 |
| react::complexity | 6 |
| solid::solid/method-complexity | 6 |
| conventions::conventions/usage-pair | 5 |
| dry::dry/similar-expression | 5 |
| dependency-graph::orphaned-nodes | 4 |
| cross-domain::cross-domain/written-never-read | 3 |
| react::accessibility | 1 |
| schema::invalid-json | 1 |
| schema::dynamic-sql-construction | 1 |

**endless-guessing — 259 advisory findings (99 files)**

| analyzer::rule | count |
| --- | --- |
| documentation::parameter-documentation | 108 |
| documentation::return-documentation | 41 |
| dry::duplicate-string-literal | 34 |
| dry::duplicate-import | 24 |
| data-access::loop-query | 14 |
| react::performance | 12 |
| schema-code::too-many-queries | 6 |
| schema::dynamic-sql-construction | 4 |
| data-access::sql-injection-risk | 3 |
| documentation::function-documentation | 3 |
| security::unescaped-html-interpolation | 3 |
| styles::styles/token-bypass | 3 |
| cross-domain::cross-domain/multi-table-write | 2 |
| cross-domain::cross-domain/written-never-read | 1 |
| solid::function-length | 1 |

**knex — 635 advisory findings (474 files)**

| analyzer::rule | count |
| --- | --- |
| dry::duplicate-string-literal | 517 |
| dry::dry/structural-similarity | 18 |
| data-access::hardcoded-connection | 16 |
| solid::solid/class-size | 15 |
| cross-domain::cross-domain/read-never-written | 14 |
| solid::solid/open-closed | 11 |
| solid::function-length | 9 |
| data-access::sql-injection-risk | 7 |
| data-access::loop-query | 6 |
| schema-code::table-naming-convention | 6 |
| solid::interface-size | 4 |
| schema-code::too-many-queries | 3 |
| dependency-graph::orphaned-nodes | 2 |
| schema-code::reserved-word | 2 |
| documentation::parameter-documentation | 1 |
| dry::duplicate-import | 1 |
| dry::dry/similar-expression | 1 |
| secrets::hardcoded-secret | 1 |
| security::command-injection-risk | 1 |

**primer-css — 18 advisory findings (137 files)**

| analyzer::rule | count |
| --- | --- |
| styles::styles/z-index-singleton | 11 |
| dry::duplicate-import | 2 |
| dependency-graph::unreferenced-module | 1 |
| documentation::function-documentation | 1 |
| dry::duplicate-string-literal | 1 |
| styles::styles/token-bypass | 1 |
| styles::styles/z-index-sprawl | 1 |

**blitz — 1,034 advisory findings (788 files)**

| analyzer::rule | count |
| --- | --- |
| dependency-graph::unreferenced-module | 205 |
| documentation::function-documentation | 191 |
| documentation::method-documentation | 161 |
| styles::styles/declaration-set-similarity | 161 |
| dry::duplicate-string-literal | 55 |
| react::raw-element | 54 |
| dry::duplicate-import | 44 |
| react::performance | 37 |
| dependency-graph::orphaned-nodes | 35 |
| documentation::class-documentation | 34 |
| styles::styles/token-bypass | 16 |
| dry::dry/structural-similarity | 10 |
| schema-code::reserved-word | 7 |
| documentation::parameter-documentation | 4 |
| documentation::return-documentation | 3 |
| secrets::hardcoded-secret | 3 |
| solid::function-length | 3 |
| conventions::conventions/naming | 2 |
| data-access::loop-query | 2 |
| styles::styles/undefined-class | 2 |
| conventions::conventions/export-shape | 1 |
| dependency-graph::circular-dependency | 1 |
| schema-code::too-many-queries | 1 |
| security::dynamic-require-of-project-path | 1 |
| solid::solid/method-complexity | 1 |

### Net reconciliation

| corpus | prior pin | this run | Δ | primary cause |
| --- | --- | --- | --- | --- |
| recall-protocol | 5,109 | 5,373 | +264 | migration (undefined-class +302) + corpus drift (−4 files) |
| hhra-org | 1,269 | 1,126 | −143 | corpus drift (−61 files) |
| endless-guessing | 258 | 259 | +1 | corpus drift (+10 files) |
| knex | 606 | 635 | +29 | migration (read-never-written +12, schema-code +11, data-access +6) |
| primer-css | 18 | 18 | 0 | — |
| blitz | 1,040 | 1,034 | −6 | migration (unknown-table −7, too-many-queries +1) |

---

## Re-measure at read-only clones for all six (2026-10-12) — 5.1.2 surface

This run closes the last contingent measurement: the 2026-10-11 run left knex / primer-css /
blitz measured *in place* because their live checkouts happened to sit at their pins. A
checkout sitting at its pin today is development scratch that can drift tomorrow; a
validation corpus must be reproducible. All six corpora are now materialized from
read-only, detached clones, and the machinery resolves that directory as the canonical
source.

### Mechanism — `resolveCorpusDir` now resolves the read-only clones

`resolveCorpusDir` (`scripts/corpus-pins.ts`) now resolves `<playground>/corpus-readonly/<name>`
(previously the live checkouts under `<playground>/<name>`). `assertCorpusPinned` then holds
permanently against a clone that is never edited, rather than failing whenever the live
checkout is mid-edit. All six clones are detached at their pins and carry zero dirty paths:

| corpus | pinned SHA | clone HEAD | content hash | dirty |
| --- | --- | --- | --- | --- |
| recall-protocol | c007f6ed | c007f6ed | 877aebb2… | 0 |
| hhra-org | 56bb7c87 | 56bb7c87 | 55045b31… | 0 |
| endless-guessing | 4a0f2792 | 4a0f2792 | 9ad5bc5a… | 0 |
| knex | e25d54bc | e25d54bc | bf724ec9… | 0 |
| primer-css | 48826969 | 48826969 | f90db060… | 0 |
| blitz | b18f8187 | b18f8187 | bcb539c8… | 0 |

The existing checkouts under `/Users/ben/playground/` were **not touched**. `measure-corpus-counts.ts`
is invoked with the clone path directly and re-asserts the pin before running, so the
measurement reads pinned bytes.

### Net reconciliation (5.1.2 vs 859d385)

| corpus | 5.1.0 (`859d385`) | 5.1.2 (`47b4100`) | Δ | cause |
| --- | --- | --- | --- | --- |
| recall-protocol | 5,373 | 5,066 | −307 | `undefined-class` 304→0; `orphaned-nodes` 24→21 |
| hhra-org | 1,126 | 1,126 | 0 | — |
| endless-guessing | 259 | 259 | 0 | — |
| knex | 635 | 644 | +9 | `hardcoded-secret` 1→10 |
| primer-css | 18 | 18 | 0 | — |
| blitz | 1,034 | 827 | −207 | `unreferenced-module` 205→0; `orphaned-nodes` 35→33 |

Three corpora are byte-identical to `859d385`. The three that move do so through exactly
four rules, each attributable to a named commit. Every other migrated rule (96 of the 97)
is unchanged on all six corpora — including the entire styles surface (`token-bypass`,
`off-scale`, `value-drift`, `declaration-set-similarity`), which the `2c64391` expander
rework touched with a **zero finding-count delta** (the resolution behavior changed, the
counts did not).

### The four movements, attributed

1. **recall-protocol `styles::styles/undefined-class` 304 → 0 (−304).** The +302 the
   2026-10-11 run flagged and disposed ("admitted unprovable classes, not real undefined
   classes — 0/304 real") is closed. `6babc21` made `projectRoot` required and threaded it
   through `AnalysisContext`, so the Tailwind expander inits with a real root and reads the
   CSS-first `@theme`/`@import` config; the companion styles commits (`0293941`, `3ed90b3`,
   `4493f68`, `e3f2408`, `c165ffa`) moved the defined-class catalog onto the CSS parser and
   stopped splitting single-letter selector fragments. The rule now emits the single
   `undefined-class-disabled: 1` coverage diagnostic (recall-protocol carries one site whose
   undefined-class check is disabled) instead of 304 severe findings. This is the resolution
   of a flagged disposition, **not a new regression** — the 304 were never real undefined
   classes.

2. **blitz `dependency-graph::unreferenced-module` 205 → 0 (−205), surfaced instead as
   `unresolved-dynamic-import: 205`.** This is `13e514a`, and it is the exact gap the
   2026-10-11 "Three-rule disposition #3" named: a module reachable *only* through a computed
   specifier was flagged "dead" with no exclusion. The fix withholds the whole rule when the
   corpus carries any unresolved computed specifier (`hasUnresolvedDynamicImports`) and reports
   the affected modules as `unproven` through the `unresolved-dynamic-import` coverage channel.
   blitz is the only six-corpus member with computed specifiers, so only it moves. The
   205 → 205 is a **disposition move, not a finding-count change**: those modules were never
   provably dead; the tool now says so instead of asserting "dead". The three corpora that
   still report `unreferenced-module` (recall 114, hhra 84, primer 1) carry zero computed
   specifiers, so their dead-code findings remain sound.

3. **`dependency-graph::orphaned-nodes` recall 24 → 21 (−3), blitz 35 → 33 (−2).**
   `e5369ad` stopped flagging nested closures as orphaned. This is a genuine false-positive
   reduction, orthogonal to the per-node emission question (disposition #1 below).

4. **knex `secrets::hardcoded-secret` 1 → 10 (+9).** `9382ba5` removed four suppression
   filters from `hardcoded-secret` (the minimum-length gate, the PLACEHOLDERS list, the
   email/URL/camelCase shape tests, and the test/fixture-file skip). knex's
   connection-string-heavy test and example fixtures were the corpus most suppressed by those
   filters; nine sites now fire that were previously dismissed without establishing anything
   about the site. blitz's three `hardcoded-secret` findings already passed all four filters,
   so blitz is unchanged.

### Three-rule dispositions (re-settled on the 5.1.2 surface)

The 2026-10-11 dispositions were written against `859d385`; re-settled against `47b4100`:

1. **`orphaned-nodes` is already per-node — zero-delta, no fix needed.** Confirmed again:
   the rule emits one located finding per orphaned node (recall 21, blitz 33, hhra 4, knex 2 —
   every count names individual nodes, and the template `{node}` renders one name each). The
   premise "emits one finding whose message carries a count" names `review-orphans` (a separate
   suggestion-type rule whose message is `{nodes}`), not `orphaned-nodes`. No change was made;
   the only movement (−3/−2) is `e5369ad`'s unrelated nested-closure fix.

2. **`token-bypass` — the `--` guard is exact; no divergence.** `matchBypassToken` returns
   null for `property.startsWith('--')` (a custom-property *definition* site) and for
   `property.startsWith(')` (a broken `var(` reference). The guard runs over located
   declarations only: the CSS-in-JS path (`extractFromCSSinJS`) and inline-style path
   (`extractFromInlineStyle`) each produce a `property` from a located declaration, and the
   JS-object-literal path (`parseStyleObjectExpression`) excludes `-` from its key regex, so a
   `--`-prefixed object key never reaches the guard as a false "definition site". No input
   exists where `startsWith('--')` and "is a custom-property definition site" disagree. The
   counts are unchanged (recall 442, blitz 16, endless 3, primer 1). No fix.

3. **`unreferenced-module` — the gap was real at `859d385` and is now fixed by `13e514a`.**
   At `859d385` the divergence existed: blitz's 205 modules reachable only through a computed
   specifier were flagged "dead". The 2026-10-11 disposition called it a wording/assertion gap;
   `13e514a` fixed it by routing the disclosure into the phase-model coverage channel and
   withholding the dead-code assertion when any computed specifier is unresolved. The
   re-measure is the evidence: blitz `unreferenced-module` 205 → 0 and `unresolved-dynamic-import`
   0 → 205. A module reachable only through a computed specifier no longer appears in the
   unreferenced set.

### Fresh per-corpus counts (this run, 5.1.2)

hhera-org, endless-guessing, and primer-css are **byte-identical to the 5.1.0 tables above**
(1,126 / 259 / 18 findings respectively) and are not re-listed. The three changed corpora:

**recall-protocol — 5,066 advisory findings (2,095 files)**

| analyzer::rule | count |
| --- | --- |
| documentation::parameter-documentation | 1014 |
| styles::styles/off-scale | 759 |
| documentation::function-documentation | 574 |
| documentation::return-documentation | 545 |
| styles::styles/token-bypass | 442 |
| dry::duplicate-string-literal | 371 |
| data-access::loop-query | 178 |
| dependency-graph::unreferenced-module | 114 |
| react::raw-element | 111 |
| react::performance | 95 |
| solid::function-length | 95 |
| dry::dry/structural-similarity | 90 |
| documentation::method-documentation | 80 |
| schema-code::too-many-queries | 78 |
| conventions::conventions/usage-pair | 60 |
| dry::duplicate-import | 58 |
| styles::styles/mechanism-fragmentation | 52 |
| conventions::conventions/error-handling | 51 |
| solid::solid/method-complexity | 33 |
| react::complexity | 29 |
| dependency-graph::orphaned-nodes | 21 |
| security::command-injection-risk | 22 |
| dry::dry/similar-expression | 21 |
| styles::styles/declaration-set-similarity | 21 |
| schema::stale-table-reference | 17 |
| documentation::class-documentation | 16 |
| cross-domain::cross-domain/written-never-read | 14 |
| data-access::sql-injection-risk | 13 |
| cross-domain::cross-domain/read-never-written | 12 |
| react::accessibility | 12 |
| cross-domain::cross-domain/multi-table-write | 11 |
| solid::parameter-count | 11 |
| conventions::conventions/naming | 10 |
| styles::styles/mechanism-mixing | 9 |
| styles::styles/z-index-singleton | 7 |
| dry::dry/duplicate | 6 |
| conventions::conventions/import-form | 5 |
| styles::styles/value-drift | 3 |
| solid::solid/class-size | 2 |
| solid::interface-size | 2 |
| conventions::conventions/export-shape | 1 |
| styles::styles/z-index-sprawl | 1 |

Coverage diagnostics (this run): `cannot-fire` 5,489, `unresolved-query` 1,885,
`manifest-stale` 16, `undefined-class-disabled` 1. The `undefined-class-not-found` diagnostic
is gone from recall-protocol (it was the pre-fix disclosure of the 304).

**knex — 644 advisory findings (474 files)**

| analyzer::rule | count |
| --- | --- |
| dry::duplicate-string-literal | 517 |
| dry::dry/structural-similarity | 18 |
| data-access::hardcoded-connection | 16 |
| solid::solid/class-size | 15 |
| cross-domain::cross-domain/read-never-written | 14 |
| solid::solid/open-closed | 11 |
| secrets::hardcoded-secret | 10 |
| solid::function-length | 9 |
| data-access::sql-injection-risk | 7 |
| data-access::loop-query | 6 |
| schema-code::table-naming-convention | 6 |
| solid::interface-size | 4 |
| schema-code::too-many-queries | 3 |
| dependency-graph::orphaned-nodes | 2 |
| schema-code::reserved-word | 2 |
| documentation::parameter-documentation | 1 |
| dry::duplicate-import | 1 |
| dry::dry/similar-expression | 1 |
| security::command-injection-risk | 1 |

**blitz — 827 advisory findings (788 files)**

| analyzer::rule | count |
| --- | --- |
| documentation::function-documentation | 191 |
| documentation::method-documentation | 161 |
| styles::styles/declaration-set-similarity | 161 |
| dry::duplicate-string-literal | 55 |
| react::raw-element | 54 |
| dry::duplicate-import | 44 |
| react::performance | 37 |
| documentation::class-documentation | 34 |
| dependency-graph::orphaned-nodes | 33 |
| styles::styles/token-bypass | 16 |
| dry::dry/structural-similarity | 10 |
| schema-code::reserved-word | 7 |
| documentation::parameter-documentation | 4 |
| documentation::return-documentation | 3 |
| secrets::hardcoded-secret | 3 |
| solid::function-length | 3 |
| conventions::conventions/naming | 2 |
| data-access::loop-query | 2 |
| styles::styles/undefined-class | 2 |
| conventions::conventions/export-shape | 1 |
| dependency-graph::circular-dependency | 1 |
| schema-code::too-many-queries | 1 |
| security::dynamic-require-of-project-path | 1 |
| solid::solid/method-complexity | 1 |

Coverage diagnostics (this run): `cannot-fire` 1,327, `unresolved-query` 352,
`unresolved-dynamic-import` 205, `manifest-stale` 17, `undefined-class-not-found` 13.
The `unresolved-dynamic-import: 205` is the disclosure of the modules the 5.1.0 run flagged
"dead" — now reported `unproven`.

## Release 5.5.0 — re-measure at read-only clones (2026-12-08)

Ledger for the 5.5.0 release: every corpus measured cold with the `v5.4.1` build (`0c013ae`)
and with `origin/main` at `b231593` (`b23159315859ba2007df343c00d890cb48480c0d`, 58 commits
after `v5.4.1`), then diffed per `analyzer::rule` and per finding (file + line + message;
`orphaned-nodes` keyed on file + line + node name, because `6305d25` reworded its message).
Every nonzero delta is attributed to a named commit by bisect — intermediate builds at
`a34e0d4`, `64041cf`, `fc4ead6`, `9c676a9`, `9266dc1`, `816ca41`, `999d375`, `8a14f0e`,
`dc923cc`, `8956546`, `781ee2e`, `9d332f4`, `79de8db`, `9f1d5e2`, `f070e41`, `2c0c13b`, each
measured on the corpora that move. **No delta is left unexplained.**

Command, per build and corpus, run from the build's own worktree with a fresh data dir:
`CODE_AUDITOR_DATA_DIR=<scratch>/ca-<build>-<corpus> npx tsx scripts/measure-corpus-counts.ts <corpus>`.
`scripts/measure-corpus-counts.ts` is byte-identical at `v5.4.1` and `b231593`, so no
workaround was needed for the base build; the run used a copy of that script whose counting
logic is unchanged and which additionally dumps every advisory violation and diagnostic to
JSON (the per-finding diff above needs it). `corpus-pins.json` is unchanged — no clone SHA moved.

**Clone dirt (hhra-org, recall-protocol).** Both read-only clones under `corpus-readonly/`
show a single dirty path, ` D .code-index/index.db` (a tracked file deleted from the
working tree), so `assertCorpusPinned` refuses them. They were **not** repaired (read-only).
Instead each was cloned to scratch (`git clone --no-hardlinks` from the read-only clone,
detached at its pinned SHA — `528807e0` / `47cf2ced` — zero dirty paths, content hash
matching the pin), and both builds measured that copy. The other five were measured in place.

### Totals (5.4.1 → 5.5.0 head)

| corpus | files | 5.4.1 (`0c013ae`) | head (`b231593`) | Δ |
| --- | --- | --- | --- | --- |
| recall-protocol | 2,094 | 4,991 | 4,947 | −44 |
| openstatus | 3,241 | 4,738 | 4,550 → **4,529** after `4f0ff84` | −188 / **−209** |
| hhra-org | 693 | 1,076 | 1,076 | 0 (+3 −3) |
| blitz | 788 | 911 | 868 | −43 |
| knex | 474 | 635 | 565 | −70 |
| endless-guessing | 134 | 272 | 270 | −2 |
| primer-css | 137 | 18 | 18 | 0 |

Files analyzed are identical on every corpus. None of the seven corpora contains a `.lua`
file, so the Lua commits (`9db85ba`, `4a6062a`, `b99223d`, `f386a3d`, `d932db4`, `b231593`)
and the coverage-panel commit (`aa37185`, `coverageFormatFor`) are zero-delta on findings —
confirmed by `2c0c13b → b231593` = 0 on knex and hhra-org and by every other corpus's delta
being fully accounted for before `2c0c13b`.

### Per-rule deltas, attributed

| corpus | analyzer::rule | 5.4.1 | head | Δ | cause |
| --- | --- | --- | --- | --- | --- |
| recall-protocol | dry::duplicate-string-literal | 289 | 270 | −19 | `a34e0d4` |
| recall-protocol | data-access::loop-query | 178 | 160 | −18 | `9266dc1` −13; `8a14f0e` −6 +1 |
| recall-protocol | dependency-graph::orphaned-nodes | 21 | 14 | −7 | `ef713d5` −12; `6305d25` +5 |
| openstatus | dependency-graph::orphaned-nodes | 138 | 25 → **4** | −113 / **−134** | `ef713d5` −134; `6305d25` +21; `4f0ff84` −21 (Go runtime entry points) |
| openstatus | dry::duplicate-string-literal | 499 | 424 | −75 | `a34e0d4` |
| hhra-org | dependency-graph::orphaned-nodes | 4 | 2 | −2 | `ef713d5` −4; `6305d25` +2 |
| hhra-org | dry::duplicate-string-literal | 126 | 125 | −1 | `a34e0d4` |
| hhra-org | schema-code::table-naming-convention | 12 | 14 | +2 | `9d332f4` |
| hhra-org | cross-domain::cross-domain/read-never-written | 15 | 16 | +1 | `8956546` |
| blitz | dependency-graph::orphaned-nodes | 33 | 0 | −33 | `ef713d5` |
| blitz | dry::duplicate-string-literal | 49 | 39 | −10 | `a34e0d4` |
| knex | dry::duplicate-string-literal | 517 | 449 | −68 | `a34e0d4` |
| knex | dependency-graph::orphaned-nodes | 2 | 0 | −2 | `ef713d5` |
| knex | solid::solid/open-closed | 11 | 10 | −1 | `c86e975` |
| knex | schema-code::table-naming-convention | 6 | 7 | +1 | `999d375` −2; `9f1d5e2` +3 |
| endless-guessing | dry::duplicate-string-literal | 54 | 52 | −2 | `a34e0d4` |

Sum check: recall −19 −18 −7 = −44; openstatus −113 −75 = −188; hhra −2 −1 +2 +1 = 0;
blitz −33 −10 = −43; knex −68 −2 −1 +1 = −70; endless −2. Every other rule on every corpus
is identical between the two builds.

### The causes

1. **`a34e0d4` — `duplicate-string-literal` skips a test assertion's expected value**
   (recall −19, openstatus −75, knex −68, blitz −10, endless −2, hhra −1; −175 total).
   Bisect: `v5.4.1 → a34e0d4` reproduces each corpus's full `duplicate-string-literal` delta
   and nothing else (the three commits before it, `85a0fa4` / `b8353cd` / `ab665ff`, only
   change scoped runs). Findings disappear when ≤2 non-assertion occurrences remain, and
   survivors drop their count (knex `'two@example.com'` 14→12, `'table context'` 10→3; recall
   `"chain gun"` 9→4 and re-anchors from line 101 to 121; knex postgres `create type` re-anchors
   1509→1545 as the asserted first occurrence is dropped). Samples: endless
   `expect(raw).toContain('Max-Age=0')` ×3, knex `'Defined query timeout of 200ms…'` in
   `expect(...).to.equal`, blitz `"error from plugin1"` in `plugin.test.ts`. Precision fix.

2. **`ef713d5` + `6305d25` — `orphaned-nodes` is inbound-only, and every value-position
   identifier counts as a reference** (recall −7, openstatus −113, blitz −33, hhra −2,
   knex −2). Bisect: the whole movement lands in `fc4ead6 → 9c676a9` (`c86e975`, `5f015e5`,
   `6305d25`, `ef713d5`, `b7c8c0a`, `9c676a9`), with no orphan change at `64041cf` or
   `fc4ead6`. The two commits pull in opposite directions; separated by finding:
   - **Removed (`ef713d5`, value-position references) — 4 + 134 + 33 + 12 + 2 = 185.**
     Functions live only through `export { X }`, `export default X`, `module.exports = X`
     or a value position: openstatus/hhra/recall shadcn re-export lists (`AlertDialog*`,
     `Card*`, `Table*`, `Select`, `Tooltip*`, `Sheet*`, `Collapsible`, `CommandDialog`), all
     33 blitz page/layout/seed defaults (`LoginPage`, `Layout`, `RootErrorFallback`, `seed`,
     `Home`, `PageWith*`), knex `BlobHelper` (`oracledb/utils.js`) and `build`
     (`schema/compiler.js`).
   - **Added (`6305d25`, inbound-only) — recall +5, openstatus +21, hhra +2.** An uncalled
     function that itself calls others is now an orphan. recall: `getOrCreateSource`,
     `callResearch`, `parseListCell`, `buildMenuBlock`, `cloneHref` — all verified uncalled
     (grep finds only the declaration); hhra: `createActivityHandler` / `createStatsHandler`
     (DI factories declared but never invoked); openstatus: `history()` in
     `tinybird/src/audit-log/examples.ts` (its only call is commented out) **plus 20 Go
     runtime entry points** — `main` in 4 `cmd/…/main.go` / `railway-proxy/main.go` and the
     protobuf-generated `init` in 16 `*.pb.go` files. See *Open item* below.
   - Net: openstatus −134 +21 = −113; recall −12 +5 = −7; hhra −4 +2 = −2.

3. **`c86e975` — open-closed exempts caught-value `instanceof` narrowing** (knex −1).
   `Client` (`lib/client.js:53`): its only user-defined-type `instanceof` is
   `catch (error) { … if (error instanceof TimeoutError) … }` (line 492). Bisect window
   `fc4ead6 → 9c676a9`; the class is not on line 1, so `5f015e5` (line-1 class node) does
   not apply. Precision fix.

4. **`9266dc1` — a Map field and a `DurableObjectNamespace` are not DB handles**
   (recall loop-query −13). Bisect: `9c676a9 → 9266dc1` −13 (the intervening `6c03281`
   changes scoped runs only). The R3 handle credit is now scoped to the proven member path,
   so `env.WF.create(...)` (`discovery-drain.ts:749/798`, `generation-gap-drain.ts`),
   `env.UPLOADS.list(...)` (`backup-workflow.ts:267/282`) and Map lookups
   (`memoization.ts:63`, `strategist-tools.ts:933`) inside loops are no longer "DB queries
   inside a loop". Precision fix.

5. **`8a14f0e` — the rows a DB wrapper returns are not a DB handle** (recall loop-query
   −6 +1 = −5). Bisect: `999d375 → 8a14f0e` (single commit). Removed: calls on a wrapper's
   result rows — `strategies.slice(...)` (`lookup-heroes.ts:24`), `builds.slice(...)`
   (`delete-legacy-ungrounded-builds.ts:65`), `sourceMeta.get(...)` (`duo-articles.ts:609`),
   `assetMap.get(...)` (`fan-creations/index.ts:213`), `promote-prose-powers.ts:74`,
   `duo-articles.ts:454`. The +1 is a re-anchor, not a new site: `groom-strategies.ts` loop
   at 191 was reported on `groom(...)` (line 196) and is now reported on the real
   `d1Execute(UPDATE hero_strategies …)` at line 204.

6. **`999d375` — a bind value / chained call carries no SQL position** (knex
   table-naming −2). Bisect: `816ca41 → 999d375` (the only other commit, `e286f64`, is
   test-only). Removed: `Table name 'users  table'` at `test/unit/schema-builder/{better-sqlite3,sqlite3}.js`
   — knex's own DDL-parser unit tests (`compileCreateTable(parseCreateTable(sql), wrap)` over a
   literal `CREATE TABLE "users  table" …`), parser input rather than a query. The same
   commit also removes the `cannot-fire` diagnostic at the neighbouring test (line 4168).

7. **`9f1d5e2` — a concatenation of literal SQL at a handle call is read** (knex
   table-naming +3). Bisect: `79de8db → 9f1d5e2` (single commit). Added: `Table name 'TEST'`
   at `test/integration2/schema/misc.spec.js:2162/2171/2177`, each a `'CREATE TABLE "TEST" (…' + '…'`
   concatenation that was previously dropped and is now read. See *Open item*.

8. **`9d332f4` — a local-constant lookup reads the binding its use sees** (hhra
   table-naming +2). Bisect: `8956546 → 9d332f4` +2, `8956546 → 781ee2e` 0 (between them only
   `c1d12d5` docs and `e9698a7` test). `fifra-inadvertent.ts` declares `const query` twice in
   nested scopes; the call at line 635 now resolves to the binding it actually sees, whose SQL
   reads `"PDP DRI Data"."Commodity_Ref"` (outer `FROM` and `NOT IN` subquery). Real finding —
   the table name is PascalCase.

9. **`8956546` — a constant bound to a conditional of literal SQL is read** (hhra
   read-never-written +1). Bisect: `8a14f0e → dc923cc` 0, `dc923cc → 8956546` +1 (between them
   only `289e6c0`, test-only). `compliance-enhanced-cached.ts:634` binds its query to
   a template-literal ternary (`cond ? <SELECT … FROM compliance_residue_summary_cache …> : <SELECT …>`); both
   branches are now read, surfacing `compliance_residue_summary_cache` as read with no writer
   in app code (it is populated by `database/scripts/unified-precalculation.sql` through a
   `compliance_residue_summary_cache_temp` swap, which the lifecycle view does not follow).
   Previously the whole ternary was unread.

Commits with **zero finding delta on all seven corpora**: the scoped-run fixes (`85a0fa4`,
`b8353cd`, `ab665ff`, `6c03281`), index-path fixes (`7ef765d`, `f73c846`), dead-helper
removals (`09498d7`, `7470949`, `9c676a9`), `5f015e5` (no corpus has a line-1 class with a
later type switch), `64041cf`, `fc4ead6`, `816ca41`, `1c140fa`, `48147a4`, `dc923cc`,
`781ee2e`, `cfb6afb`, `79de8db`, `842a809`, `f070e41`, `2c0c13b`, `28c2645`, every Lua
commit, `aa37185`, and the test/docs-only commits. The schema commits among them move
**coverage diagnostics** only (below).

### Coverage diagnostics (not findings)

| corpus | `cannot-fire` | `unresolved-query` |
| --- | --- | --- |
| recall-protocol | 5,344 → 198 | 1,880 → 25 |
| openstatus | 15,314 → 7,382 | 4,383 → 28 |
| hhra-org | 2,340 → 219 | 694 → 270 |
| blitz | 1,326 → 279 | 352 → 0 |
| knex | 14,353 → 632 | 1,509 → 82 |
| endless-guessing | 381 → 178 | 120 → 8 |
| primer-css | 18 → 0 | 3 → 0 |

All other diagnostic kinds (`unresolved-dynamic-import`, `manifest-stale`,
`undefined-class-*`) are unchanged. On the bisected corpora the drop is stepwise: `cannot-fire`
falls almost entirely at `64041cf` (a string argument is SQL evidence only when it parses or is
keyword-led — recall 5,344→176, knex 14,353→703); `unresolved-query` falls at `fc4ead6`
(identifier argument is not DB-call evidence — recall 1,880→1,236, knex 1,509→523), `9266dc1`
(recall →1,207), `816ca41` (bare wrapper call — recall →817), the `999d375`/`8a14f0e` bind-value
and wrapper-rows fixes (recall →45, knex →85), with small residual moves from `8956546` onward
(`cannot-fire` recall 176→198, knex 631→632, as conditional and concatenated SQL is now read
and some of it fails to parse). primer-css's 18 `cannot-fire` were `.has()` / `.replace()` /
`.endsWith()` string calls and undetermined-dialect parse failures on non-SQL strings — gone
under `64041cf`.

### Resolved — `orphaned-nodes` on Go entry points (surfaced by `6305d25`, fixed by `4f0ff84`)

openstatus gains 20 `orphaned-nodes` findings on Go `func main()` (4) and protobuf-generated
`func init()` (16). Both are invoked by the Go runtime, never by user code; before `6305d25`
they were masked because they have outgoing calls. They are **attributed** (inbound-only
orphan-ness, no Go runtime-entry exemption) but they are false positives, not real orphans.
**Fixed before release by `4f0ff84`** (Go `func main` / `func init` are runtime entry points):
openstatus `orphaned-nodes` 25 → 4 (−21). That is the 20 above **plus** `apps/ssh-server/main.go`
`main`, which 5.4.1 already reported (it has no outgoing calls, so the old rule caught it too) —
a pre-existing false positive removed by the same fix. The 4 that remain are TypeScript
orphans (`stringToArrayProcess`, `isSameService`, `seed`, `history`). No other corpus has Go. Similarly, the knex `'TEST'` +3 (cause 7) sits inside `expect(...).to.equal(...)`
assertion strings in a test file; the SQL is read correctly, but the "table" is an expected
DDL string, not a table the project queries.

### Fresh per-corpus counts (head `b231593`)

primer-css is byte-identical to 5.4.1 (18 findings) and is not re-listed.

**recall-protocol — 4,947 advisory findings (2,094 files)**

| analyzer::rule | count |
| --- | --- |
| documentation::parameter-documentation | 1014 |
| styles::styles/off-scale | 759 |
| documentation::function-documentation | 699 |
| documentation::return-documentation | 545 |
| styles::styles/token-bypass | 442 |
| dry::duplicate-string-literal | 270 |
| data-access::loop-query | 160 |
| dependency-graph::unreferenced-module | 114 |
| react::raw-element | 111 |
| solid::function-length | 95 |
| dry::dry/structural-similarity | 90 |
| documentation::method-documentation | 80 |
| schema-code::too-many-queries | 78 |
| conventions::conventions/usage-pair | 60 |
| styles::styles/mechanism-fragmentation | 52 |
| conventions::conventions/error-handling | 51 |
| react::performance | 33 |
| solid::solid/method-complexity | 33 |
| react::complexity | 29 |
| security::command-injection-risk | 22 |
| dry::dry/similar-expression | 21 |
| styles::styles/declaration-set-similarity | 21 |
| schema::stale-table-reference | 17 |
| documentation::class-documentation | 16 |
| cross-domain::cross-domain/written-never-read | 14 |
| dependency-graph::orphaned-nodes | 14 |
| cross-domain::cross-domain/read-never-written | 12 |
| react::accessibility | 12 |
| cross-domain::cross-domain/multi-table-write | 11 |
| solid::parameter-count | 11 |
| conventions::conventions/naming | 10 |
| dry::duplicate-import | 9 |
| styles::styles/mechanism-mixing | 9 |
| data-access::sql-injection-risk | 8 |
| styles::styles/z-index-singleton | 7 |
| dry::dry/duplicate | 6 |
| conventions::conventions/import-form | 5 |
| solid::solid/class-size | 2 |
| solid::interface-size | 2 |
| conventions::conventions/export-shape | 1 |
| styles::styles/value-drift | 1 |
| styles::styles/z-index-sprawl | 1 |

**openstatus — 4,529 advisory findings (3,241 files)** (4,550 at `b231593`; −21 Go entry points by `4f0ff84`)

| analyzer::rule | count |
| --- | --- |
| dry::dry/structural-similarity | 843 |
| documentation::parameter-documentation | 835 |
| documentation::function-documentation | 824 |
| documentation::return-documentation | 562 |
| dry::duplicate-string-literal | 424 |
| react::performance | 314 |
| documentation::method-documentation | 243 |
| styles::styles/off-scale | 86 |
| solid::function-length | 73 |
| dry::duplicate-import | 63 |
| conventions::conventions/usage-pair | 55 |
| documentation::class-documentation | 29 |
| dependency-graph::orphaned-nodes | 4 |
| react::raw-element | 22 |
| dry::dry/similar-expression | 18 |
| go::import-organization | 18 |
| react::complexity | 17 |
| solid::struct-size | 17 |
| schema-validator::missing-field | 16 |
| react::accessibility | 11 |
| conventions::conventions/naming | 8 |
| schema-code::too-many-queries | 7 |
| schema-validator::extra-field | 6 |
| dry::dry/duplicate | 5 |
| solid::solid/method-complexity | 5 |
| solid::solid/single-responsibility | 4 |
| solid::switch-size | 3 |
| go::error-handling | 2 |
| schema::invalid-json | 2 |
| solid::solid/class-size | 2 |
| solid::parameter-count | 2 |
| styles::styles/mechanism-fragmentation | 2 |
| conventions::conventions/import-form | 1 |
| cross-domain::cross-domain/written-never-read | 1 |
| data-access::sql-injection-risk | 1 |
| go::concurrency | 1 |
| secrets::hardcoded-secret | 1 |
| solid::interface-size | 1 |
| styles::styles/token-bypass | 1 |

**hhra-org — 1,076 advisory findings (693 files)**

| analyzer::rule | count |
| --- | --- |
| documentation::parameter-documentation | 239 |
| documentation::return-documentation | 149 |
| dry::duplicate-string-literal | 125 |
| react::performance | 112 |
| dependency-graph::unreferenced-module | 84 |
| documentation::method-documentation | 69 |
| documentation::function-documentation | 52 |
| dry::dry/structural-similarity | 47 |
| documentation::class-documentation | 39 |
| solid::function-length | 32 |
| schema-code::too-many-queries | 25 |
| cross-domain::cross-domain/read-never-written | 16 |
| schema-code::table-naming-convention | 14 |
| data-access::sql-injection-risk | 13 |
| data-access::loop-query | 13 |
| dry::duplicate-import | 11 |
| conventions::conventions/naming | 6 |
| react::complexity | 6 |
| solid::solid/method-complexity | 6 |
| conventions::conventions/usage-pair | 5 |
| dry::dry/similar-expression | 5 |
| cross-domain::cross-domain/written-never-read | 3 |
| dependency-graph::orphaned-nodes | 2 |
| react::accessibility | 1 |
| schema::invalid-json | 1 |
| schema::dynamic-sql-construction | 1 |

**blitz — 868 advisory findings (788 files)**

| analyzer::rule | count |
| --- | --- |
| documentation::function-documentation | 263 |
| documentation::method-documentation | 161 |
| styles::styles/declaration-set-similarity | 161 |
| react::performance | 62 |
| react::raw-element | 54 |
| dry::duplicate-string-literal | 39 |
| dry::duplicate-import | 37 |
| documentation::class-documentation | 34 |
| styles::styles/token-bypass | 16 |
| dry::dry/structural-similarity | 10 |
| schema-code::reserved-word | 7 |
| documentation::parameter-documentation | 4 |
| documentation::return-documentation | 3 |
| secrets::hardcoded-secret | 3 |
| solid::function-length | 3 |
| conventions::conventions/naming | 2 |
| data-access::loop-query | 2 |
| styles::styles/undefined-class | 2 |
| conventions::conventions/export-shape | 1 |
| dependency-graph::circular-dependency | 1 |
| schema-code::too-many-queries | 1 |
| security::dynamic-require-of-project-path | 1 |
| solid::solid/method-complexity | 1 |

**knex — 565 advisory findings (474 files)**

| analyzer::rule | count |
| --- | --- |
| dry::duplicate-string-literal | 449 |
| dry::dry/structural-similarity | 18 |
| data-access::hardcoded-connection | 16 |
| solid::solid/class-size | 15 |
| cross-domain::cross-domain/read-never-written | 14 |
| solid::solid/open-closed | 10 |
| solid::function-length | 9 |
| data-access::sql-injection-risk | 7 |
| schema-code::table-naming-convention | 7 |
| data-access::loop-query | 6 |
| solid::interface-size | 4 |
| schema-code::too-many-queries | 3 |
| schema-code::reserved-word | 2 |
| documentation::parameter-documentation | 1 |
| dry::dry/similar-expression | 1 |
| dry::duplicate-import | 1 |
| secrets::hardcoded-secret | 1 |
| security::command-injection-risk | 1 |

**endless-guessing — 270 advisory findings (134 files)**

| analyzer::rule | count |
| --- | --- |
| documentation::parameter-documentation | 135 |
| dry::duplicate-string-literal | 52 |
| documentation::return-documentation | 51 |
| documentation::function-documentation | 8 |
| react::performance | 5 |
| data-access::loop-query | 4 |
| schema-code::too-many-queries | 3 |
| cross-domain::cross-domain/multi-table-write | 2 |
| solid::function-length | 2 |
| solid::parameter-count | 2 |
| conventions::conventions/error-handling | 1 |
| dependency-graph::unreferenced-module | 1 |
| dry::duplicate-import | 1 |
| react::complexity | 1 |
| schema::dynamic-sql-construction | 1 |
| styles::styles/token-bypass | 1 |


## Config-exclusion fixes — re-measure (2026-12-08)

Branch `fix/config-exclusion-on-main` on top of `origin/main` `9d8a558` (release 5.5.0):
`f92b0a9` (one resolver — default excludes apply with or without a config file), `31cc8b6`
(default includePaths derived from discovery's extension set), `7544c66` (no sole-schema
fallback for JSON data), `815d085` (picomatch globs — brace alternation matches), `79b9366`
(a cross-file call never resolves to a nested closure), `00ecab4` (dependency graph's built-in
test-file rule removed), `aecae6b` (default `build` exclude root-anchored to agree with Spec 45).

None of the seven corpora has a `.codeauditor.json`, so before `f92b0a9` they ran with no
`excludePaths`/`includePaths` at all, and before `815d085` the brace globs
`**/*.test.{ts,tsx,js,jsx}` / `**/*.spec.{ts,tsx,js,jsx}` matched nothing even where they did
apply. **This is the first run in which the default test-file globs exclude anything.**

Method: every corpus measured cold with a fresh scratch `CODE_AUDITOR_DATA_DIR`, at `9d8a558`
and at **each** branch commit (`f92b0a9` … `aecae6b`, run in order), using an untracked copy of
`scripts/measure-corpus-counts.ts` with unchanged counting logic that also dumps every advisory
finding (rule + file + line + message) and the file accounting. Per-finding diffs between
consecutive commits attribute every delta. hhra-org and recall-protocol were measured on
scratch `git clone --no-hardlinks` copies detached at their pinned SHAs (`528807e0` /
`47cf2ced`; the read-only clones carry the tracked ` D .code-index/index.db` dirt), as in the
5.5.0 ledger; the other five in place. `9d8a558` reproduces the 5.5.0 ledger totals exactly on
all seven. `corpus-pins.json` is unchanged and **nothing is re-pinned**.

### Totals (5.5.0 `9d8a558` → branch `aecae6b`)

| corpus | files analyzed | 5.5.0 | branch | Δ | test files now excluded (by default glob) |
| --- | --- | --- | --- | --- | --- |
| recall-protocol | 2,094 → 1,893 | 4,947 | 4,861 | −86 | 201 (`*.test.*` 87, `*.spec.*` 114) |
| openstatus | 3,241 → 2,843 | 4,529 | 4,304 | −225 | 398 (`*.test.*` 398) |
| hhra-org | 693 → 653 | 1,076 | 1,043 | −33 | 40 (`*.spec.*` 39, `*.test.*` 1) |
| blitz | 788 → 736 | 868 | 838 | −30 | 52 (`*.test.*` 52) |
| knex | 474 → 419 | 565 | 443 | −122 | 55 (`*.spec.*` 55) |
| endless-guessing | 134 → 87 | 270 | 227 | −43 | 47 (`*.test.*` 47) |
| primer-css | 137 → 134 | 18 | 18 | 0 | 3 (`*.test.*` 3) |

The drop in files analyzed equals the test-file count on every corpus. Files touched are
identical on all seven (the excluded files are recorded `directory pruned`, rule = the glob).

### Per-rule deltas, attributed

| corpus | analyzer::rule | 5.5.0 | branch | Δ | cause |
| --- | --- | --- | --- | --- | --- |
| recall-protocol | dry::duplicate-string-literal | 270 | 177 | −93 | A (findings in excluded test files) |
| recall-protocol | dependency-graph::unreferenced-module | 114 | 121 | +7 | B (sole importers were test files) |
| openstatus | dry::duplicate-string-literal | 424 | 204 | −220 | A |
| openstatus | dry::duplicate-import | 63 | 61 | −2 | A |
| openstatus | react::performance | 314 | 313 | −1 | A |
| openstatus | cross-domain::cross-domain/written-never-read | 1 | 0 | −1 | A |
| openstatus | dependency-graph::orphaned-nodes | 4 | 3 | −1 | C (name-resolution false negative) |
| hhra-org | dry::duplicate-string-literal | 125 | 91 | −34 | A |
| hhra-org | dependency-graph::unreferenced-module | 84 | 85 | +1 | B |
| blitz | dry::duplicate-string-literal | 39 | 18 | −21 | A |
| blitz | react::raw-element | 54 | 47 | −7 | A |
| blitz | react::performance | 62 | 61 | −1 | A |
| blitz | dry::duplicate-import | 37 | 36 | −1 | A |
| knex | dry::duplicate-string-literal | 449 | 328 | −121 | A |
| knex | data-access::sql-injection-risk | 7 | 0 | −7 | A |
| knex | schema-code::table-naming-convention | 7 | 2 | −5 | A |
| knex | cross-domain::cross-domain/read-never-written | 14 | 11 | −3 | A −5, D +2 (re-anchor) |
| knex | dependency-graph::orphaned-nodes | 0 | 14 | +14 | E (`00ecab4`, tsd type tests) |
| endless-guessing | dry::duplicate-string-literal | 52 | 9 | −43 | A |

Sum check: recall −93 +7 = −86; openstatus −220 −2 −1 −1 −1 = −225; hhra −34 +1 = −33;
blitz −21 −7 −1 −1 = −30; knex −121 −7 −5 −3 +14 = −122; endless −43; primer 0. Every other
rule on every corpus is identical between the two builds.

### Per-commit stepping

| commit | effect on the seven corpora |
| --- | --- |
| `f92b0a9` defaults apply without a config file | recall −44 (`**/build/**` prunes 11 files under nested `src/pages/**/build` routes: styles/off-scale −30, token-bypass −6, declaration-set-similarity −4, usage-pair −4 (−10 +6), duplicate-string-literal −1, unreferenced-module +1); hhra −1 / openstatus −2 `schema::invalid-json` (the then hand-kept includePaths drop `.json`/`.toml`: −21 / −239 files on hhra / openstatus, fewer on the others). No test file excluded yet: the brace globs still match nothing. |
| `31cc8b6` includePaths from `ALL_EXTENSIONS` | restores every `.json`/`.toml` file and the 3 `invalid-json` findings. Against 5.5.0 the file set now differs only by recall's 11 nested build files. **Net `.json`/`.toml` effect vs 5.5.0: 0** (no-config corpora already analyzed them: no includePaths applied). |
| `7544c66` no sole-schema fallback | 0 on all seven |
| `815d085` brace globs match | the test-file exclusion (causes A–D): recall −86, openstatus −225, hhra −33, blitz −30, knex −136, endless −43, primer 0 |
| `79b9366` nested closure not a cross-file target | 0 on all seven |
| `00ecab4` graph test-file rule removed | knex +14 (cause E); 0 on the other six |
| `aecae6b` `build/**` root-anchored | recall +44, reversing `f92b0a9`'s −44 **finding for finding** (the +1/−1 in unreferenced-module/duplicate-string-literal cancel too). **Net build-anchoring effect vs 5.5.0: 0.** Root `build/` stays pruned by discovery. |

### The causes

**A — test files excluded by the default globs** (−562 across six corpora). Every removed
finding sits in a file matching `**/*.test.{ts,tsx,js,jsx}` or `**/*.spec.{ts,tsx,js,jsx}`.
No finding in a non-test file was removed or reworded by the exclusion: no
`duplicate-string-literal` survivor changed its count or anchor (per-finding diff, message
included). Note that `duplicate-string-literal` after `a34e0d4` already skipped assertion
expected values; the 532 that go here are literals repeated inside test bodies (fixtures, SQL,
ids), the rule's biggest noise source on these corpora.

**B — modules whose only importers were test files are now unreferenced** (recall +7,
hhra +1). Verified by grep in each corpus: recall `src/lib/claims/curate.ts`,
`src/lib/pick-rounds-from-scores.ts`, `src/lib/strategist-flat-build-proposal.ts`,
`src/lib/validation/strategy-prose-validator.ts`, `src/state/strategist-rail/ids.ts`,
`src/state/strategist-rail/reducer.ts`, `workers/digest/naive-baseline.ts`, and hhra
`lib/utils/organizationFilters.ts`. Each is imported only from `tests/**/*.test.ts`. These are
real under the rule's definition (no importer in the analyzed tree): production-dead code kept
alive only by its tests.

**C — openstatus `orphaned-nodes` `history` (`packages/tinybird/src/audit-log/examples.ts:36`)
disappears.** This is a false negative, not a fix. Isolated by measuring a scratch clone of
openstatus at `9d8a558` with only `packages/services/src/incident/__tests__/postmortem-draft.test.ts`
deleted: total 4,529 → 4,528, the sole change being this orphan. That test file defines its own
top-level `history()` helper. With it gone, the member calls `slack.conversations.history(…)`
(`apps/server/src/routes/slack/{channel-context,incident-events}.ts`) and
`client.conversations.history(…)` (`packages/services/src/incident/postmortem-draft.ts`) resolve
by bare name to `examples.ts`'s free `history` function, so it counts as referenced. A two-file
fixture confirms it: an uncalled `history` with no caller is reported, but adding a file
calling `slack.conversations.history()` suppresses it. This is a pre-existing graph imprecision
(a member call is credited to a same-named free function), surfaced rather than caused here.
`history` is still uncalled: its only call site is commented out.

**D — knex `read-never-written` re-anchors** (+2, part of −3). `knex_migrations` and
`test_table` were first read in now-excluded spec files (`test/cli/migrate.spec.js:48`,
`test/integration2/dialects/better-sqlite3.spec.js:87`). They are now reported at their next
read sites (`test/jake/jakelib/migrate-test.js:237`, `test/tape/crossdb-compatibility.js:44`),
which the default globs do not match. The other three (`migration_table`, `raw_table_name`,
`some_nonexisten_table`) are read only in spec files and are gone.

**E — knex `orphaned-nodes` +14: tsd type tests enter the graph** (`00ecab4`). All 14 are
`main` in `test-tsd/*.test-d.ts` (`batchInsert`, `having`, `querybuilder`, `select`, `tables`,
`transaction`, `tsd-tests1`–`8`). These are tsd type-assertion files: their `main` bodies are
type-checked and never called. The removed built-in graph rule hid them. The default globs
`*.test.{…}` / `*.spec.{…}` do not match `.test-d.ts`, so with the exclusion now config-only
they are analyzed. These are true to the rule (uncalled) but noise to a user. The fix belongs
in config (a project `excludePaths` entry, or a decision on whether the default test globs
should cover `*.test-d.ts`), not in a hard-coded predicate.

Causes ruled out at zero on all seven: the `.json`/`.toml` include fix (net 0 against 5.5.0,
see stepping), the schema single-schema fallback removal, the nested-closure resolution fix,
and `build` anchoring (net 0; it only prevents `f92b0a9` from reversing Spec 45 for recall's
11 nested build-route files).

### Addendum — default glob for tsd type tests (`**/*.test-d.{ts,tsx}`)

Cause E above (knex +14 `orphaned-nodes` on `main` in `test-tsd/*.test-d.ts`) is closed by
configuration, per the "exclusion only via config" ruling: `**/*.test-d.{ts,tsx}` is added to
the default `excludePaths`. knex: files 419 → 402 (−17 = the 17 `test-tsd/*.test-d.ts` files),
findings 443 → 411 (−32, every one inside those files: orphaned-nodes 14,
duplicate-string-literal 8, function-length 8, read-never-written 1, duplicate-import 1). No
other corpus has a `*.test-d.*` file, so the other six are unchanged.

## Member call never resolves to a free function in another file — re-measure (2026-12-08)

Branch `fix/member-call-not-free-function`, measured at `d9c2062` on top of `origin/main` `d4b1a76` (the same change lands on main as `0265b89` after the rebase noted below). The
dependency graph resolved a callee by its last segment, so a member call
(`client.conversations.history()`) was credited to an unrelated module-level `function history()`
in another file, both as a call edge (`buildReferences`) and as a name reference
(`isNameReferenced`). A member reference is now neither for a free (non-method) function declared
in another file. A call through a binding of the whole module (`import * as ns`,
`import ns = require`, `const ns = require(…)`, Go package names; recorded per file as
`namespaceImports` by the cross-language producer) still resolves as before. Same-file resolution
and method dispatch are unchanged. This closes cause C of the config-exclusion ledger above.

Method: each corpus measured cold, one run at a time, with a fresh scratch `CODE_AUDITOR_DATA_DIR`
deleted after each run, at `d4b1a76` and at `d9c2062`, dumping every advisory finding (rule, file,
line, message) for a per-finding diff. hhra-org and recall-protocol on scratch
`git clone --no-hardlinks` copies detached at their pinned SHAs, the other five in place.
`d4b1a76` reproduces the totals above on all seven (knex at its post-addendum 411).
`corpus-pins.json` is unchanged and nothing is re-pinned. The branch was then rebased onto
`3a04554` (`dry.excludePatterns` matcher; touches no dependency-graph file and none of these
corpora has a `.codeauditor.json`), so the graph delta below carries over unchanged.

| corpus | files analyzed | `d4b1a76` | `d9c2062` | Δ | cause |
| --- | --- | --- | --- | --- | --- |
| recall-protocol | 1,893 | 4,861 | 4,861 | 0 | — |
| openstatus | 2,843 | 4,304 | 4,305 | +1 | F |
| hhra-org | 653 | 1,043 | 1,043 | 0 | — |
| blitz | 736 | 838 | 838 | 0 (1 message changed) | G |
| knex | 402 | 411 | 411 | 0 | — |
| endless-guessing | 87 | 227 | 227 | 0 | — |
| primer-css | 134 | 18 | 18 | 0 | — |

Every other finding on every corpus is identical, message included.

**F — openstatus `orphaned-nodes` `history` (`packages/tinybird/src/audit-log/examples.ts:36`)
is reported again.** This is the card's real orphan. Its only call is commented out
(`// const all = await history();`, line 41). The other `history` call sites in the tree are
`slack.conversations.history(…)` (`apps/server/src/routes/slack/{channel-context,incident-events}.ts`)
and `client.conversations.history(…)` (`packages/services/src/incident/postmortem-draft.ts`), all
Slack Web API member calls. On `d4b1a76` they resolved to `examples.ts`'s `history` as the unique
global of that name. Verified by grep.

**G — blitz: two fabricated cycles drop out of the single `circular-dependency` finding**
(`packages/blitz/src/cli/utils/next-commands.ts:15`). The message goes from
`build → buildCustomServer; __ModelNames__Page → New__ModelName__Page → Show__ModelName__Page;
__ModelNames__Page → New__ModelName__Page` to `build → buildCustomServer`. The removed cycles ran
through the generator templates `packages/generator/templates/page/{index,new,__modelIdParam__}.tsx`,
whose only "calls" to one another are `Routes.Show__ModelName__Page(…)`,
`Routes.New__ModelName__Page(…)` and `Routes.__ModelNames__Page(…)`. These are member calls on
`Routes`, the route manifest imported from `@blitzjs/next`, which return URL objects. They are not
calls to the page components declared in the sibling files. Verified by grep. The real
`build → buildCustomServer` cycle remains. The count is unchanged because the rule emits one
finding per corpus listing every cycle.

## Config-only test exclusion (debt card `built-in-test-file-exclusions-are-replaced-by-configuration`, 2026-12-08)

Ben's ruling: "magic exceptions are not super valuable, they will cause random behavior for
customers. if we need to exclude test files, do so via config." Every compiled-in "is this a
test file?" predicate that dropped findings is removed; the top-level `excludePaths` is the only
decision. The default `excludePaths` now carries each test runner's own discovery convention:
`*.{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}`, `__tests__/`, `*.test-d.{ts,tsx}`,
`*_test.go`, `*_spec.lua`. No default names `test/` or `tests/` directories (no runner defines
them as test-only), so files there are now analyzed by every analyzer.

Measured cold, origin/main `e3f824d` (base) against the branch rebased onto it, same corpus trees (hhra-org and
recall-protocol from scratch `--no-hardlinks` clones at their pinned sha), scratch
`CODE_AUDITOR_DATA_DIR`, `scripts/measure-corpus-counts.ts` plus a per-finding dump
(analyzer, rule, file, line, message) diffed as multisets.
The same measurement was first taken against `d4b1a76` and again after rebasing onto
`3a04554` and `e3f824d`: the branch's delta (added and removed findings, compared per
finding) is identical on all seven against every base. Only openstatus's base total differs
(4,304 at `d4b1a76`, 4,305 at `e3f824d`: the member-call fix's +1 orphan, outside this change).

| corpus | files | findings | delta |
| --- | --- | --- | --- |
| blitz | 736 → 736 | 838 → 845 | +7 |
| endless-guessing | 87 → 87 | 227 → 287 | +60 |
| hhra-org | 653 → 653 | 1,043 → 1,062 | +19 |
| knex | 402 → 402 | 411 → 899 | +488 |
| openstatus | 2,843 → 2,806 | 4,305 → 4,355 | +50 |
| primer-css | 134 → 131 | 18 → 18 | 0 |
| recall-protocol | 1,893 → 1,893 | 4,861 → 4,909 | +48 |

Every added finding sits in a `test/` or `tests/` directory (or blitz's `integration-tests/`).
Every removed finding sits in a file the new default globs prune. Nothing outside those paths
moved: no finding in an ordinary source file was added, removed or reworded.

### Deltas by removed site

| corpus | rule | Δ | removed site |
| --- | --- | --- | --- |
| blitz | solid/class-size | +4 | SOLID `isTestFile` (`/tests\//` *substring*): `integration-tests/utils/{browsers/base,browsers/playwright,browsers/selenium,wd-chain}.ts` |
| blitz | function-documentation | +2 | documentation `exemptPatterns` `/tests?/`: `packages/blitz-rpc/test/blitz-test-utils.ts` |
| blitz | dry/structural-similarity | +1 | DRY default `excludePatterns` `**/test/**`: `packages/generator/templates/pages/test/utils.tsx` |
| endless-guessing | function / parameter / return-documentation | +10 / +30 / +15 | documentation `/tests?/`: `tests/e2e/*`, `tests/row-schemas.ts`, `tests/tier.ts` |
| endless-guessing | unreferenced-module | +3 | reachability `isTestFile` (`/tests/`): `tests/e2e/bootstrap.ts`, `tests/row-schemas.ts`, `tests/tier.ts` (imported only by excluded `*.spec.ts`) |
| endless-guessing | too-many-queries | +2 | querySites `isTestOrSpecPath` (`tests/`): `tests/e2e/teardown.ts` `teardownRun` (22), `sweepOrphans` (6) |
| hhra-org | function / return-documentation | +8 / +8 | documentation `/tests?/`: `tests/e2e/helpers/*` |
| hhra-org | unreferenced-module | +3 | reachability `isTestFile`: `tests/e2e/fixtures/auth.ts`, `tests/e2e/helpers/{filter,reports}-helpers.ts` |
| knex | dry/structural-similarity, dry/similar-expression, dry/duplicate | +191, +132, +8 | DRY `**/test/**`: `test/unit` 315, `test/jake` 9, `test/integration` 5, `test/tape` 2, `test/cli` 1 (the 132 similar-expression are the fixture objects the old DRY comment named) |
| knex | too-many-queries | +120 | querySites `isTestOrSpecPath` (`test/`): `test/unit` 118, `test/integration` 2 |
| knex | function-documentation | +12 | documentation `/tests?/`: `test/jake-util` |
| knex | function-length | +11 | SOLID `isTestFile` (`test/`): `test/unit` 10, `test/integration` 1 |
| knex | hardcoded-secret | +9 | secrets test-program skip (mocha → `test/`): `test/unit` 4, `test/knexfile.js` 2, `test/integration2` 2, `test/tape` 1 |
| knex | loop-query | +5 | data-access `isTestOrSpecPath` (`test/`): `test/unit` |
| openstatus | function / parameter / return-documentation | +17 / +12 / +8 | documentation `/tests?/` |
| openstatus | dry/structural-similarity | +15 | DRY `**/test/**`: `packages/db/src/test/factories.ts` 14, `packages/services/test/helpers.ts` 1 |
| openstatus | duplicate-string-literal | −2 | new default glob `**/__tests__/**`: `packages/status-fetcher/__tests__/helpers.ts` (files −37 = that file + 36 `*_test.go`) |
| primer-css | — | 0 | new default glob `**/__tests__/**`: files −3 (`__tests__/.eslintrc.json`, `__tests__/utils/{css,docs}.js`), none carried a finding |
| recall-protocol | function / parameter / return-documentation | +17 / +10 / +8 | documentation `/tests?/` |
| recall-protocol | unreferenced-module | +13 | reachability `isTestFile`: 13 modules under `tests/` (e2e helpers, `tests/pipeline/node-sqlite-d1.ts`, `tests/telemetry/rows.ts`, …), each imported only by excluded `*.test.ts`/`*.spec.ts` |

Sum check: blitz 4+2+1 = 7; endless 55+3+2 = 60; hhra 16+3 = 19; knex 331+120+12+11+9+5 = 488;
openstatus 37+15−2 = 50; primer 0; recall 35+13 = 48.

Sites at zero on all seven: the Go producers' `*_test.go` and `Test*`/`Benchmark*`/`Example*`/`Fuzz*`
skips (openstatus's 36 `*_test.go` are now pruned by the default glob, and no non-test Go function
carries a test prefix), the Lua busted skips (no Lua corpus), security-defects test/fixture skip,
schema DDL replay / unknown-table test filter, and unfiltered-query's test filter.

**Reading the knex +488.** These are true to each rule (knex's `test/unit` really does repeat
fixture objects and run 120 functions over the query ceiling) but they are test code. Under the
ruling they are a configuration question: a project that does not want `test/` audited adds
`"**/test/**"` to `excludePaths`. Whether the *default* list should also name `test/` and
`tests/` directories is left to Ben. It would remove all of the above and the test-dir findings
those corpora already carried from analyzers that never skipped them (orphaned-nodes,
read-never-written, …).

## Release 5.6.0 — cold re-measure at read-only clones (2026-12-13)

5.5.0 (`9d8a558`) was tagged but never published; 5.6.0 is cut from `origin/main` `c839127`,
which carries the config-exclusion, DRY exclude-pattern, member-call and config-only test
exclusion changes recorded in the three sections above. The release commit changes version
stamps and the CHANGELOG only; no analyzer source moved after `c839127`.

Measured cold at `c839127` with `scripts/measure-corpus-counts.ts`, a fresh
`CODE_AUDITOR_DATA_DIR` per corpus, every corpus asserted pinned (`corpus-pins.json`
unchanged). hhra-org and recall-protocol were measured from `--no-hardlinks` scratch clones
detached at their pins (same clone dirt as the 5.5.0 section, not repaired).

| corpus | files | findings | vs. "Config-only test exclusion" ledger |
| --- | --- | --- | --- |
| blitz | 736 | 845 | identical |
| endless-guessing | 87 | 287 | identical |
| hhra-org | 653 | 1,062 | identical |
| knex | 402 | 899 | identical |
| openstatus | 2,806 | 4,355 | identical |
| primer-css | 131 | 18 | identical |
| recall-protocol | 1,893 | 4,909 | identical |

No delta to adjudicate. Against 5.4.1 the movement is the sum of the "Release 5.5.0" section
and the three sections after it.

## Go package imports resolve through go.mod — re-measure (2026-12-13)

Card `go-files-in-an-imported-package-are-reported-unreferenced`, found by the known-answer
corpus spike on owncast/owncast. Go files had no `file-imports` edges (the extractor read
JS/TS syntax only), and a Go import path names a package directory that the file-path
classifier could not resolve, so every Go file had zero importers.

Only openstatus among the seven corpora contains Go (67 non-test `.go` files). Measured cold
on the branch (`scripts/measure-corpus-counts.ts`, fresh data dir) against the
"Release 5.6.0" row:

| corpus | files | findings | diagnostics moved |
| --- | --- | --- | --- |
| openstatus | 2,806 → 2,806 | 4,355 → 4,355 | `unresolved-dynamic-import` 504 → 449 |

Adjudicated per file (full CLI audit, main vs branch, the set of files named by an
`unresolved-dynamic-import` unproven-module diagnostic): 55 removed, all `.go`; 0 added. openstatus
carries an unresolved dynamic import, so `unreferenced-module` already withheld every finding
there and listed modules without an importer as unproven. The 55 Go files now have importers,
so they are no longer unproven. This is also why no pinned corpus showed the defect. The
other six corpora contain no Go file and cannot move.

Outside the pinned set: owncast/owncast@23b6e586 `unreferenced-module` on `.go` 171 → 0.
An independent grep finds no non-main Go package there that non-test code fails to import.

## Default excludes name `test/`, `tests/`, `spec/` and `_next/` — re-measure (2026-12-14)

Branch `fix/default-excludes-test-dirs-and-next-export` (b8deae1 + 9d910be) adds
`**/test/**`, `**/tests/**`, `**/spec/**` and `**/_next/**` to the default `excludePaths`
(decision recorded on cards `built-in-test-file-exclusions-are-replaced-by-configuration`
and `committed-build-output-is-named-not-silently-audited`). The `likely-build-output`
hint is a coverage diagnostic and moves no finding count.

Measured cold with `scripts/measure-corpus-counts.ts`, fresh data dir per corpus, pins
unchanged; hhra-org and recall-protocol from the same scratch clones as 5.6.0. Each delta
was adjudicated at file level against a 5.6.0 (`c718d39`) JSON audit of the same tree:
"in excluded dirs" counts the 5.6.0 findings whose root-relative path has a `test/`,
`tests/`, `spec/` or `_next/` segment.

| corpus | files | findings | Δ vs 5.6.0 | 5.6.0 findings in excluded dirs | residual |
| --- | --- | --- | --- | --- | --- |
| blitz | 736 → 730 | 845 → 840 | −5 | 5 | 0 |
| endless-guessing | 87 → 78 | 287 → 224 | −63 | 63 | 0 |
| hhra-org | 653 → 648 | 1,062 → 1,034 | −28 | 28 | 0 |
| knex | 402 → 175 | 899 → 94 | −805 | 805 | 0 |
| openstatus | 2,806 → 2,778 | 4,355 → 4,302 | −53 | 53 | 0 |
| primer-css | 131 → 131 | 18 → 18 | 0 | 0 | 0 |
| recall-protocol | 1,893 → 1,877 | 4,909 → 4,862 | −47 | 48 | +1 |

recall-protocol's +1, the only finding present on the branch and absent from 5.6.0:
`unreferenced-module` on `src/state/strategist-rail/derive.ts`. Its only importers are
seven `tests/state/strategist-rail/*.vitest.test.ts` files plus `tests/…/invariants.ts`;
with `tests/` excluded no analyzed file imports it, so it is correctly reported — the same
disposition a module imported only by `*.test.ts` files already had. Every other removed
finding (−48) sits in an excluded directory; no finding outside one was removed.

knex's −805 exceeds 5.6.0's own test-directory increase (+488, "Config-only test
exclusion") by 317: those are the `test/` findings knex carried before 5.6.0 from analyzers
that never had a test-file skip. Removing them is the point of the directory default.

## Release 5.6.1 — cold re-measure of the merged tree (2026-12-14)

5.6.0 (`c718d39`) was tagged but never published; 5.6.1 merges `fix/go-package-imports`,
`fix/go-vendor-imports`, `fix/html-sink-replace-argument` and
`fix/default-excludes-test-dirs-and-next-export` onto it. Measured cold with
`scripts/measure-corpus-counts.ts`, fresh data dir per corpus, pins unchanged (hhra-org and
recall-protocol from the same scratch clones as 5.6.0).

| corpus | files | findings | vs. "Default excludes name `test/` …" section |
| --- | --- | --- | --- |
| blitz | 730 | 840 | identical |
| endless-guessing | 78 | 224 | identical |
| hhra-org | 648 | 1,034 | identical |
| knex | 175 | 94 | identical |
| openstatus | 2,778 | 4,302 | identical |
| primer-css | 131 | 18 | identical |
| recall-protocol | 1,877 | 4,862 | identical |

No new delta: the Go import fixes move only openstatus's `unresolved-dynamic-import`
coverage diagnostic (adjudicated in "Go package imports resolve through go.mod"; no corpus
vendors Go), and the `replace()` fix measured identical on every corpus on its own branch.

## Go parity branch (`feat/language-parity`) — cold re-measure (2026-12-15)

Measured cold at `ae0c6d4` with `scripts/measure-corpus-counts.ts`, a fresh
`CODE_AUDITOR_DATA_DIR` per corpus, every corpus asserted pinned (`corpus-pins.json`
unchanged): the five `~/playground/corpus-readonly` trees, plus hhra-org and
recall-protocol from their `--no-hardlinks` scratch clones at the pins. Main was measured
the same way at `70395d3` and matches the 5.6.1 section exactly.

| corpus | files | findings | vs. "Release 5.6.1" |
| --- | --- | --- | --- |
| blitz | 730 | 840 | identical |
| endless-guessing | 78 | 224 | identical |
| hhra-org | 648 | 1,031 | −3 |
| knex | 175 | 94 | identical |
| openstatus | 2,778 | 4,393 | +91 |
| primer-css | 131 | 18 | identical |
| recall-protocol | 1,877 | 4,862 | identical |

**hhra-org −3 (`cross-domain/written-never-read`)**: `sample_ownership`,
`certifier_residue_tests` and `upload_jobs` are declared as Drizzle tables, and their
table objects are imported and read through the builder (`.from(sampleOwnership)` in
three files; `.from(certifierResidueTests)`; `JobRepository` selects `uploadJobs`). The
schema-usage fact cannot see builder reads, so the lifecycle rules now skip an ORM table
whose binding some file imports. `file_storage` (declared, imported by nobody, read by raw
SQL, written by nothing) is still reported: the skip needs evidence of ORM access.

**openstatus +102 (−18 files)**:
- **−18 files, −26 findings that main already reported (18 `import-organization`, 8
  `struct-size`)**: the 18 protoc-generated `*.pb.go` files, now left out by
  `excludeGenerated` (default true). Each carries the `// Code generated … DO NOT EDIT.`
  header (https://go.dev/s/generatedcode). The branch would otherwise have added 574 more
  findings in them (getters without doc comments, repeated strings).
- **−22 schema-validator (16 `missing-field`, 6 `extra-field`)**: a TS
  `interface Monitor { name; status; uptime; data }` (a status-page UI example) and a
  validator-object `interface Assertion { schema; assert }` were compared with unrelated
  Go structs of the same name. A pair is now compared only when the two sides share at
  least half of their wire field names (Go json tag names).
- **+147 Go, all newly possible**: the Go rules now read Go.
  - documentation: +53 class, +26 function, +28 method. Exported Go declarations with no
    doc comment; sampled against source, every one is an exported type or func with an
    empty preceding line. Methods declared in a different file from their struct are
    reported as methods.
  - DRY: +10 `duplicate-string-literal` (log and error messages repeated 3–4×; struct
    tags are excluded), +15 `dry/similar-expression` (near-identical struct literals for
    the same target, e.g. three `TCPData{…}` builds in one handler), +8
    `dry/structural-similarity`.
  - SOLID: +5 `function-length` (the 217–287-line protocol handlers), +2
    `parameter-count` (`sendEcho` 8, `recordGaugeWithUnit` 7).
- **+3 TS**:
  - +1 `function-length` and +1 `solid/method-complexity` on `updateStatusPage`: 287
    lines, complexity 69. It is a method in the object literal `statusPageServiceImpl`.
    Main dropped every method that was not on a class declared in the same file, so
    object-literal methods were never measured. This is a fixed false negative.
  - +1 `hardcoded-secret` (`OPENAI_APPS_CHALLENGE_TOKEN`, a 43-character value): a
    **false positive**. The value is the response body of a public
    `GET /.well-known/openai-apps-challenge`, a domain-verification proof. Carded:
    `a-value-served-as-a-response-body-is-not-a-secret`.

Net: 4,302 − 26 − 22 + 147 + 3 = 4,404.

**Review fixes (re-measured at `a41d9ac`; the six other corpora are identical to
`da251c3`).** openstatus 4,404 → 4,393, files 2,760 → 2,778, each item checked
finding-by-finding against a `da251c3` build on the same tree:

- **files +18:** exactly the 18 files that declare `// Code generated … DO NOT EDIT.`
  (`apps/checker/proto/private_location/v1/*.pb.go` and the like). They are now read as
  context for the rest of the code instead of dropped, and named in the
  `generated-excluded` diagnostic; none of their findings is reported (0 findings in
  them).
- **`method-documentation` −12:** exported methods on unexported types —
  `statusCode.IsSuccessful` (×2, two packages), `jobRunner.{DNS,GRPC,HTTP,ICMP}Job`,
  `privateLocationHandler.{IngestDNS,IngestGRPC,IngestHTTP,IngestICMP,IngestTCP,Monitors}`.
  go/doc never shows a method of an unexported type, so it is not public API.
- **`function-documentation` +1:** `apps/checker/handlers/handler.go:18`
  `NewHTTPClient`. The comment above it (`// Authorization could be handle by
  middleware`) is separated by a blank line, so it is not its doc comment (go/doc takes
  only the adjacent comment group); before the fix it was wrongly read as one.

Net: 4,404 − 12 + 1 = 4,393. No other rule moved on any corpus.

**Precision round 2 (re-measured at `ef35327`, frozen snapshots, telemetry off).**

| corpus | findings | change |
| --- | --- | --- |
| blitz | 838 | −2 |
| endless-guessing | 224 | identical |
| hhra-org | 1,021 | −10 |
| knex | 93 | −1 |
| openstatus | 3,802 | −591 |
| primer-css | 18 | identical |
| recall-protocol | 4,844 | −18 |

Every delta is `dry/structural-similarity`, adjudicated site by site against `726c2a5`
(findings dumped with `MEASURE_FINDINGS_OUT`); every other rule's findings are identical,
file and line, on all seven corpora:

- **One finding per copy** (`6d88eb3`). The rule reported every similar *pair*, so a block
  resembling K earlier blocks got K findings. It now reports each copy once, against the
  earliest similar block. New count = old count of distinct sites, exactly: blitz 10 → 8,
  knex 18 → 17, hhra-org 47 → 37, recall-protocol 90 → 72, openstatus 851 → 262 sites.
- **Go type declarations are not code blocks** (`6d88eb3`). openstatus 262 → 260: the two
  sites that disappear are struct declarations (field lists sharing a token shape). No site
  appeared on any corpus.

The other commits in the round move nothing here: `b27ed2d` (Go SQL from sibling-file
constants, placeholder lists, fixed ranges) and `02ed04c` (UPPER_SNAKE tables;
a concatenation is not one quoted literal) change no count on these corpora, and
`726c2a5` keeps parsed literal nodes on the old unquoting, so every coverage diagnostic
(unresolved-query, cannot-fire) is identical site for site to `27293e0`.

**Precision round 3 (re-measured commit by commit from frozen `git archive` snapshots,
fresh data dir per corpus, telemetry off; final at `d257474`).**

| corpus | findings | vs. round 2 |
| --- | --- | --- |
| blitz | 838 | identical |
| endless-guessing | 224 | identical |
| hhra-org | 1,016 | −5 |
| knex | 92 | −1 |
| openstatus | 3,790 | −12 |
| primer-css | 18 | identical |
| recall-protocol | 4,844 | identical |

Every step was measured on its own snapshot; each delta below is pinned to its sites
(findings dumped with `MEASURE_FINDINGS_OUT`, diagnostics with `MEASURE_DIAGNOSTICS_OUT`):

- **`798b2ee` (printf templates are not duplicated values), openstatus −9
  `duplicate-string-literal`**: `apps/checker/pkg/job/http_job.go:174`, a `%w` error
  format, is a template its call fills, correctly gone. The other 8 were
  `strftime('%s', 'now')` repeated across 8 Drizzle schema files (`maintenance.ts:30`,
  `monitor_incident.ts:44`, `monitor_tag.ts:25`, `notification.ts:24`,
  `page_components.ts:45`, `private_locations.ts:25`, `status_reports.ts:32`,
  `user.ts:30`): a repeated SQL value, not a template, wrongly dropped here and restored
  by the next commit.
- **`12ce887` (a format template is one its own call fills), openstatus +8**: the same 8
  `strftime` sites, back.
- **`42256c3` (error-handling follows err's value through scopes), openstatus −2
  `error-handling`**: `apps/checker/handlers/dns.go:60` and `:247`, where byte order
  paired an `err` with a different closure's check.
- **`00cd766` (struct-size judges structs that carry behavior), openstatus −8
  `struct-size`**: data records with no methods: `handlers/checker.go:26`,
  `handlers/grpc.go:20`, `handlers/icmp.go:20`, `pkg/job/monitors.go:3`,
  `internal/database/models.go:17`, `server/ingest_grpc.go:12`,
  `server/ingest_http.go:16`, `server/ingest_icmp.go:12`.
- **`a26912d` (ambient parameters are not inputs), openstatus −1 `parameter-count`**:
  `apps/checker/pkg/otel/otel.go:99` `recordGaugeWithUnit` is `ctx` + 6.
- **`174e203` (Go-built SQL, Go schemas, pg_/sqlite_ catalog prefixes)**: hhra-org −1
  `read-never-written` (`app/api/health/database/route.ts:92` reads
  `pg_stat_user_tables`, a PostgreSQL catalog view); knex −1 `read-never-written`
  (`scripts/stress-test/knex-stress-test.js:102`, `pg_stat_activity`). hhra-org
  `unresolved-query` 266 → 264: `certifier-upload-processor.ts:234` and `:240` passed
  `organizationId` (a bound value) as if it held SQL; only the SQL-position argument is
  read now.
- **`d0a09e2` (placeholder casts parse)**: hhra-org `cannot-fire` 214 → 213,
  `queue-worker/src/processing-service.ts:99` (`jsonb_set(…, $2::jsonb)`) now parses. No
  finding changed.
- **`d257474` (routine bodies are database reads and writes), hhra-org −4
  `read-never-written`**: `"Certifier Data"."Certifier_Test_Results"`
  (`countries/route.ts:22`), `compliance_cache_metadata`
  (`compliance-enhanced-cached.ts:722`), the FIFRA cache metadata
  (`fifra-inadvertent-cached.ts:660`) and `high_risk_cache_metadata`
  (`highRisk-cached.ts:224`) are written inside `DO $$ … $$` blocks in
  `database/scripts/*.sql` (e.g. `unified-precalculation.sql:2779`,
  `update-certifier-residue-levels-apply.sql:34`).

`359636e`, `c8afacb`, `c2c43ec`, `6e7b153` and `b592ed9` move no count on these corpora.

### Precision round 4 (`dd81bbf` → `5213dc6`)

Measured on the pinned trees from a frozen archive of each commit. Totals at
`5213dc6`: blitz 838, endless-guessing 224, hhra-org 1016, knex 92, openstatus 3790,
primer-css 18, recall-protocol 4841.

- **`dd81bbf` (a loop over a collection literal is not an N+1), recall-protocol −3
  `loop-query`**: each loop walks a fixed list of table names written in the code:
  `scripts/audit-claim-corpus.ts:55` (three synergy tables),
  `scripts/inspect-claims-table.ts:30` (three strategist tables) and
  `scripts/verify-0165.ts:26` (five duo-article tables).

`48b6b08` (Go struct fields, Go loop re-fold, the DB package API surface) and
`5213dc6` (Go names resolve in their own function) move no count on these corpora:
their effect is on Go receivers reached through struct fields, locals bound in
several functions and result-set values, shapes the pinned Go code (openstatus)
does not exercise. Both are pinned by Go fixture rows that fail on the build before
them.

### Precision round 5 (`1265c80`, `a9161cd`)

- **`1265c80` (pagination and retry loops are not per-item), recall-protocol −1
  `loop-query`** (157 → 156): `scripts/load-vectorize.ts:64`, a keyset page loop
  (`for (;;)` running `… WHERE id > ? ORDER BY id LIMIT ?` with `lastId` advanced from
  each page). The per-row `UPDATE` loop above it in the same file is still reported.
  The commit's subject line was reused by mistake; its git note carries the correct
  description.

`a9161cd` (`$n` placeholders parse when no dialect is detected) moves no count on
these corpora.

`c2e9958` (Go: a value returned only as constants is value-free), `7dbf20c` (Go: a
value checked against an identifier pattern is value-free) and `2eff9cc` (one
identifier-pattern rule for both languages; TS `await` and checked fields) move no
count on these corpora. `2eff9cc` also tightens the TypeScript guard (a `^.+$` or
multiline check no longer clears a value); no pinned corpus had relied on one.

### Precision round 6 (`f22dfd4`, `3680787`, `f1f77cd`)

`f22dfd4` (a comment in an argument list, or a `.Scan` chain, hid the query),
`3680787` (Go reads identifier validators by what they do) and `f1f77cd` (TS: a
pattern check nested under a condition no longer clears a value) move no count on
these corpora. `3680787` and `f1f77cd` also stop a check nested under a condition from
clearing a value (Go and TS); no pinned corpus had relied on one. Each is pinned by
fixture or characterization rows that fail on the build before it.


### Precision round 7 (`d60a2b3` … `551640a`)

Measured from frozen worktree snapshots (fresh data dir per corpus, telemetry off)
against round 6's `d682fd6`. hhra-org and recall-protocol are measured from clean
clones at their pins: both working trees have a deleted, committed
`.code-index/index.db` (a legacy in-project index our own notice calls safe to
delete), and the measure script refuses a dirty corpus.

| corpus | `d682fd6` | `551640a` | delta |
| --- | --- | --- | --- |
| blitz | 838 | 836 | −2 |
| endless-guessing | 224 | 224 | — |
| hhra-org | 1,016 | 1,013 | −3 |
| knex | 92 | 92 | — |
| openstatus | 3,790 | 3,776 | −14 |
| primer-css | 18 | 18 | — |
| recall-protocol | 4,840 | 4,816 | −24 |

Every delta is pinned to its sites (both builds' CLIs over the corpus, findings
diffed by rule, file and line), and to a commit by bisecting where a range was
measured at once:

- **`be31331` duplicate-string-literal: a URL route path is a name.** blitz −2
  (`integration-tests/auth-with-rpc/src/custom-plugin/plugin.ts:16` `"/custom-plugin"`,
  `packages/blitz/src/cli/utils/routes-manifest.ts:279` the `"/_app"` page keys),
  openstatus −2 (`apps/web/next.config.ts:145` a redirect `source`,
  `apps/web/src/data/content.ts:31` an `href`), hhra-org −1 (`app/stack.tsx:8`
  `"/dashboard"`), recall-protocol −11 (API paths such as `"/api/heroes"` and
  `"/api/uploads/"` in `scripts/extract-strategies.ts` ×4,
  `scripts/discovery-drain-monitor.ts:39`, `scripts/reprocess-all-cached.ts:129`,
  `scripts/verify-corroboration.ts:45`, `scripts/verify-d1-published-asset-urls.ts:79`,
  `src/ops/verify-d1-published-asset-urls.ts:101`,
  `src/components/admin/AdminStrategyKnowledge.tsx:226`, `workers/discovery-drain.ts:382`).
- **`be31331` dry/similar-expression: a Go literal of a named type compares
  `Field=value` pairs**, openstatus −5. `apps/checker/pkg/scheduler/scheduler.go:145`,
  `:200`, `:251`, `:306` are four `tasks.Task{…}` sharing three scheduling values,
  under the four-value floor; `apps/checker/handlers/tcp.go:307` is the same type with
  different values. The old findings were keyed on the field names alone.
- **`be31331` struct-size counts untagged fields**, openstatus −1:
  `apps/checker/handlers/dns.go:21` `DNSResponse`, every field `json:`-tagged.
- **`d16c5dc`/`be31331` concurrency reports captured writes only**, openstatus −1:
  `apps/private-location/internal/server/status_update.go:37`, a goroutine on its own
  detached context that writes nothing it captured.
- **`267f215` duplicate-string-literal (Go) counts goconst's positions**, openstatus −5:
  log messages passed as call arguments (`.Msg("failed to send event to tinybird")`
  and similar) at `apps/checker/handlers/checker.go:257`, `grpc.go:228`, `icmp.go:210`,
  `tcp.go:204`, `apps/checker/pkg/otel/otel.go:161`.
- **`963cfec` a field of a safe value is safe**, hhra-org −2 sql-injection-risk:
  `app/private/admin/sample-ownership/page.tsx:46`, `:58`, Drizzle
  `` sql`${userOrganizations.userId} IS NULL` `` where the column comes from the
  statically imported schema module (bisected: reported at `db6cbcf`, not at `963cfec`).
- **conventions/usage-pair, recall-protocol 60 → 47.**
  - 7 removed by `be31331`/`d16c5dc`/`95b72d3` (a helper in the same directory may
    make the companion call; mining reads direct calls), measured at `286c573`:
    `scripts/extract-stadium-builds.ts:239`, `scripts/generate-stadium-build.ts:79`,
    `src/lib/hero-create-api.ts:58` ×2, `src/lib/hero-d1-insert-builders.ts:210`,
    `src/lib/stadium-pipeline-v2.ts:100`, `src/ops/call-admin-llm-descriptions.ts:200`.
  - 6 removed by `8be3a28` (a call through a local function value is no call; a
    function whose every caller makes the companion call is exempt):
    `src/lib/build-edit-auth.ts:29`, `src/lib/require-feature-flag.ts:37` ×2,
    `src/pages/api/heroes/by-slug/[slug]/drafts/[draftId].ts:93` ×2,
    `src/pages/api/heroes/by-slug/[slug]/stadium-builds.ts:227`.
  - `8be3a28` also added 31 (53 → 78), every one mined with `run` as its antecedent:
    `db.prepare(…).bind(…).run()` was recorded as a bare `run`, the name of the
    project's own shell helper. `462c3e0` records a method of a call's result as
    `().run`, and `006951e` keeps such a method from being mined as a consequent
    (Drizzle's `db.select().from(t)`, which added 2 on hhra-org between those two
    commits). The 31 removed are, site for site, the 31 added; hhra-org usage-pair
    nets to zero.
- **hardcoded-connection, hhra-org +1 then −1.** `d16c5dc` added the `postgresql://`
  spelling, and its authority pattern accepted `...`, so help text
  (`scripts/update-certifier-residue-levels.js:87`, `DATABASE_URL="postgresql://..."`)
  was reported (bisected to `d16c5dc`). `551640a` requires a letter or digit in the
  authority.

`e79f457`, `b5d42a0`, `677d6ab`, `a23f69b`, `71fb5bf`, `5f8bef6`, `8a86416`, `db6cbcf`,
`da7c4a8` and `074b380` move no count on these corpora. Each change is pinned by fixture
or unit rows that fail on the build before it.

Correction: the round-7 board comments made between the reboot and this entry said
"all 7 corpora identical", but hhra-org and recall-protocol had not been measured in
those runs. The measure loop now reads both from clean clones and refuses to compare
an unmeasured output.

### Precision round 8 (`baf1840`, `5d4ac57`, `14530ad`)

Measured as round 7 (frozen snapshots, fresh data dir, telemetry off; hhra-org and
recall-protocol from clean clones), against the round-7 run at `551640a` (the
`5.7.0` release content).

| corpus | `551640a` | `5d4ac57` | delta |
| --- | --- | --- | --- |
| blitz | 836 | 836 | — |
| endless-guessing | 224 | 224 | — |
| hhra-org | 1,013 | 1,013 | — |
| knex | 92 | 92 | — |
| openstatus | 3,776 | 3,776 | — |
| primer-css | 18 | 18 | — |
| recall-protocol | 4,816 | 4,827 | +11 |

- **`baf1840` (Go: a query reads a sibling file's package constant as its SQL
  text)** moves no count here (no Go SQL built from a sibling-file constant in
  these corpora; `baf1840` alone measured identical on all seven).
- **`5d4ac57` multi-table-write, recall-protocol +11 (11 → 22), 0 removed.** The
  call graph is now built from the run, so the rule's depth-1 callee expansion
  (dead while the graph was read from the never-filled index) charges a function
  with its direct callees' writes. Added:
  `scripts/test-stage0-idempotency.ts:84` `main`,
  `src/lib/build-review-store.ts:479` `upsertDraftReview`,
  `src/lib/corpus-prune-drain.ts:36` `drainCorpusPruneJobs`,
  `src/lib/stage0/ingest-foundational-kit.ts:215` `removeStaleDuplicate`,
  `src/pages/api/admin/ability/extract-knowledge.ts:506` `POST`,
  `src/pages/api/admin/ability/promote-knowledge.ts:713` `POST`,
  `src/pages/api/admin/scrape-pile/icon-fix.ts:163` `POST`,
  `src/pages/api/admin/scrape-pile/power-icon-fix.ts:151` `POST`,
  `src/pages/api/admin/stage0/ingest-foundational-kit.ts:49` `POST`,
  `src/pages/api/auth/verify-otp.ts:80` `POST`,
  `src/pages/api/heroes/[id]/index.ts:808` `DELETE`.
  Read against source: `verify-otp` `POST` writes `otp_challenges` and `users`
  itself and `entitlement_usage`, `entitlements`, `user_sessions` through two
  callees, five sequential statements with no batch; `upsertDraftReview` writes the
  review row, then its callee runs two separate batches (delete children, insert
  children); `drainCorpusPruneJobs` updates job state around a prune and an FTS
  reconcile. Each is a multi-table write outside one transaction, which is what the
  rule reports. The same commit's schema-usage anchor fix (identical SQL in several
  functions attributed to each call, not all to the first) and the uncovered-risk
  guard move no other count: uncovered-risk is opt-in and none of these corpora
  enables it.
- **`14530ad` (an unproven receiver is not a clean sql-injection-risk
  candidate)** moves no finding count on any corpus. knex's `cannot-fire`
  diagnostics rise 95 → 206: TypeScript sites whose SQL is built by
  interpolation and whose literal pieces read as SQL are now nominated as
  unproven receivers. They are knex's own dialect compilers handing
  interpolated DDL/DML to `this.pushQuery(…)` / `this.unshiftQuery(…)` (e.g.
  `lib/dialects/cockroachdb/crdb-tablecompiler.js:33`,
  `lib/dialects/mysql/schema/mysql-tablecompiler.js:66`) and
  `wrapSqlWithCatch`, plus a few keyword-led prose strings to commander's
  `.description(…)` in `bin/cli.js`, the same evidence standard a static string
  argument already meets. Before, those sites were invisible to every list: the
  rule could not judge them and said nothing.

### Precision round 9 (`de7d7d6`, `6807d83`)

- **`de7d7d6` (receiver-bound usage pairs: a lock taken and never released)**
  moves no count on any corpus or on the evaluation repo. No measured code takes
  a lock without its deferred unlock in a package where the pair is the norm.
- **`6807d83` (Go error-handling: an error discarded with `_`)**: openstatus
  3776 → 3778 (`go::error-handling` +2), every other corpus identical. Both
  sites are real discards:
  - `apps/checker/handlers/checker.go:99`: `jsonBytes, _ := json.Marshal(i)` of
    an `interface{}`, which fails on an unsupported type; the empty result then
    reads as "no assertions".
  - `apps/checker/handlers/dns.go:287`: `workspaceId, _ := strconv.Atoi(...)`,
    where a malformed id silently becomes workspace 0.

  On the evaluation repo the first version reported 57 discards. 46 of them
  carried a golangci `//nolint:errcheck` with a written reason, and 2 were
  `crypto/rand.Read`, which go doc says never returns an error. The shipped
  version honors the directive and generates never-fail functions out of the
  table, which leaves 9 (6 `fmt.Fprintf` to a CLI writer, 2 `os.RemoveAll` in
  cleanup, 1 `strconv.ParseInt` in a mock): plain `_` discards with no recorded
  reason, the set `errcheck -blank` reports.


### Precision round 10 (`d08941f`, `366e57f`, `0f479a2`)

- **`d08941f` (schema-usage warning from the run's facts)** and **`366e57f`
  (Node package resolution past the audit root)** move no count: every corpus and
  the evaluation repo has its `package.json` at the audited root, and the warning
  is not a finding. `366e57f` shows only on subdirectory audits: this project's
  own `src/` (verify-self) goes from 413 cannot-fire sites to 72 (`chalk` 333 → 0).
- **`0f479a2` (Go package comments checked by default)**: openstatus 3778 → 3798
  (`documentation::file-documentation` +20), every other corpus identical.
  Adjudicated both ways against the source. openstatus has 22 Go packages
  (directories with a non-test `.go` file). None has a `// Package` comment. 20
  hand-written packages are all reported: checker's `checker`, `cmd/private`,
  `cmd/server`, `handlers`, `pkg/{assertions,job,logger,otel,scheduler,tinybird}`,
  `request`; private-location's `cmd/server`,
  `internal/{database,logs,models,server,tinybird,workflows}`; `railway-proxy`;
  `ssh-server`. The 2 not reported are the two `proto/private_location/v1`
  packages, every file of which is `// Code generated … DO NOT EDIT.` (read as
  context, never reported). No documented package is reported.

  Evaluation repo: 4660 → 4721 (`go::file-documentation` 0 → 61). 96 Go
  packages, 63 without a package comment, 2 of those entirely generated: 61
  expected, 61 reported, no difference in either direction.
- **`b81b477` (Go class-size counts a type's methods across its package)**:
  openstatus 3798 → 3799 (`solid/class-size` 2 → 3), every other corpus
  identical. The new finding is `apps/checker/handlers/handler.go:9` `Handler`,
  aggregate complexity 263 across 7 files: 10 methods (grep of
  `func (h *Handler)` over the package's non-test files: 10 in 6 files, plus the
  declaring file). The old count saw none of them, since `handler.go` declares
  only the struct. Its method count (10) is under the limit, so complexity is
  the only threshold it crosses.

  Evaluation repo: `go::solid/class-size` 18 → 30. 6 newly reported types and 6
  existing ones re-counted (e.g. 41 → 242 methods across 39 files). Every
  reported count was checked against a grep of the type's receivers over its
  package's non-test files: 13 types, all exact.
- **`e22c424` (Go doc rules: every exported type, and the comment's form)**:
  openstatus 3799 → 3818 (`class-documentation` 82 → 99,
  `function-documentation` 851 → 853), every other corpus identical. All 19
  read against the source; each is what golint/revive `exported` reports:
  - 13 undocumented exported interfaces and named types: `checker/grpc.go:22`
    `GRPCTLSMode`, `pkg/job/job.go:30` `JobRunner`, the three `Client`
    interfaces (checker `pkg/tinybird`, private-location `internal/tinybird`,
    `internal/workflows`), and the `AssertionType` / `StringComparator` /
    `NumberComparator` / `RecordComparator` (/ `Record`) string types in
    checker `request/request.go` and private-location `internal/models`;
  - 3 type comments that do not open with the name: `// Only used for
    Tinybird.` above `GRPCData`, `ICMPData`, `TCPData` (checker `handlers/`);
  - 2 function comments: `// Helper to parse assertions` above
    `ParseAssertions` (`internal/server/monitors.go:89`) and `ParseRecordAssertions`
    (`:146`).

  Evaluation repo: +44 (`class-documentation` 97 → 138, `function-documentation`
  26 → 27, `method-documentation` 135 → 137), nothing removed. 24 undocumented
  exported types (20 interfaces + 4 named types, as the card counted) and 20
  comments not opening with the name; each of the 20 read: a rationale comment
  directly above the declaration, which go/doc shows as its documentation.
- **`5b402f4` (usage-pair requires the consequent to act on the antecedent's result; guarded-by for receiver fields):** openstatus −55, recall-protocol −47, hhra-org −5 `conventions/usage-pair`; blitz, endless-guessing, knex, primer-css identical. Every removed finding was listed on the previous build (3ab5422) and read against source; all are co-occurrence, none an undischarged result:
  - openstatus: `onSubmit` → `startTransition` / `toast.promise` / `console.error` (12 each, UI form handlers); `withTransaction` ↔ `requireScope` (17: token-addressed self-service subscriber endpoints with no scope by design, scope-checked functions that write nothing so need no transaction, and a handler authorizing via the user actor); `createJsonLDGraph` → `getJsonLDBreadcrumbList` (2).
  - recall-protocol: response-helper co-occurrence (`jsonOk`/`jsonFail`/`jsonDbUnavailable`/`getDb`, 34), cookie/header parsing (10), and `isAdminAuthorized` → `jsonOk`/`jsonFail` (9) — every flagged caller returns an inline `Response` 404/500 on the unauthorized branch.
  - hhra-org: `buildBaseDRIQuery` → `queryLogger.log`/`.error` (4), `requireAdminAPI` → `getDb` (1).
  - Evaluation repo (Go): usage-pair 3 → 0, exactly the card's three sites (`errors.Is` beside a decode; a lock beside a pure helper). No new `concurrency` finding: its one multi-field locking type holds the lock in every method touching a field, directly or through a helper called only under it.
- **`05f4ffb` (checked field paths; two-level receiver field with an in-file constructor):** all 7 corpora identical; evaluation repo identical (4774). Its remaining receiver site (`table := qualify(r.opts.Schema, r.opts.Table)`) keeps firing because the constructor that validates and stores `opts` is in a sibling file; the in-file rule declines rather than guess. Filed as its own card with the sibling-file regexp gap.
- **`8ed3fdc` + `89e5788` (sibling-file validation; per-call helper results; optional checked fields):** all 7 corpora identical. Evaluation repo (Go): sql-injection-risk 3 → 2 and dynamic-sql-construction 6 → 5, the one receiver-field site (constructor in a sibling file checks every spliced field, one of them only when set; the spliced value goes through a join helper that other calls in the package pass unchecked values). Traced token by token before and after: the nested field, `opts.Schema` and the helper's per-call result all settle.
- **`2c93ddd` (validators vouch per field, Go + TS; typed-parameter field reads; unseen-write poison):** all 7 corpora identical. Evaluation repo (Go): sql-injection-risk 2 → 0 and dynamic-sql-construction 5 → 3, the two whole-struct sites (validator checks a manifest table by allowlist and an identifier predicate; the table is copied into a batch struct read through a typed parameter). A first cut that preferred the type-field reading moved two quiet sites in another file to firing (their parameter settles only through its callers, a static allowlist); recording both readings restored them, traced token by token.
- **`62c4288` (uncovered-risk from the run's own facts; test-file roots; Go case complexity; opt-in declared; unknown-format files leave no fact incomplete; loop append for large fact fragments):** all 7 corpora identical (none opts into `coverage`, so uncovered-risk is `notApplicable` with a reason naming the key). Evaluation repo: 4768 → 5657, all +889 `duplicate-string-literal` (TS) in one generated mock file — before, `acc.push(...emitted)` overflowed the stack on its ~30k literals, so its `string-literals` fact was silently incomplete; now read whole. Its header is free-form ("auto-generated, do not edit"), which no authority treats as a generated marker (Go's exact form only; Linguist has no generic phrase rule) → correct under policy; honouring `.gitattributes linguist-generated` filed as `generated-files-declared-in-gitattributes-are-not-honoured`. Producer failures logged: 0 (was 2, plus 4 `pyproject.toml` parse drops that withheld every function-index rule).
- **`f23629f` (honour `linguist-generated` in .gitattributes, via `git check-attr`):** all 7 corpora identical; evaluation repo identical (5657). As predicted before the run: the only declaration among them is primer-css's `.github/workflows/*.lock.yml linguist-generated=true` (YAML, not audited); the evaluation repo's .gitattributes declares none.
- **`3cb5581` (one cyclomatic complexity, gocyclo's rule, for Go):** all 7 corpora identical; evaluation repo 5657 → 5656, `solid/method-complexity` (go) 17 → 16. The one finding gone is a 115-line function the old adapter scored 53 (it also counted 2 `switch`/`select` statements and 2 `default` clauses); an independent text count of its body by gocyclo's rule (1 + 21 `if` + 3 `for` + 4 non-default `case` + 11 `&&` + 9 `||`) is 49, under the threshold of 50. The 10 other Go findings only lower their reported scores by the same two node kinds and stay above 50.
- **`6c6083d` + `d6ed59e` (TypeScript SQL guards read by their body, never trusted by name; imported validators settled against the exporting module; table-membership and delegating validators read):** all 7 corpora and the evaluation repo identical to `3cb5581` (5656). `6c6083d` alone moved recall-protocol `sql-injection-risk` 8 → 9: `src/lib/pipeline/index.ts:343` (`statusCounts`) interpolates `table` after an imported `assertRegistered(table)`, whose body delegates to `getConfig(table)`: `const cfg = PIPELINES[table]; if (!cfg) throw`. That is a real validator (membership in a constant registry), so the +1 was a false positive of the narrower body reader. `d6ed59e` reads constant-table lookups and delegation, and recall-protocol's SQL findings are back to the same 8 sites, diffed line by line. `36c4dc5` (smoke telemetry) touches scripts and tests only.
- **`24e4944` + `fd62a3b` (Go: a call's SQL held in a variable is read as that statement; a page whose table name is spliced in is still a batch):** all 7 corpora identical. Evaluation repo 5656 → 5655: `loop-query` (Go) 27 → 26, the one dropped site being a keyset page loop (`SELECT id, %s FROM %s WHERE id > $1 ORDER BY id LIMIT $2` held in a local, cursor advanced each pass). `24e4944` alone changed nothing there: its statement names its table through `%s`, which builds to an unparseable `FROM ?` until `fd62a3b`.
- **`value-documentation` (new rule: an exported value with no doc comment; TS exported non-function const/let/var and names re-listed in `export { }`, Go var/const specs per golint `exported`):** every other rule's count is identical on all 7 corpora and the evaluation repo; the only deltas are the new rule's own findings, all advisory (documentation family): openstatus +1126, recall-protocol +512, hhra-org +154, blitz +103, endless-guessing +24, primer-css +3, knex +1; evaluation repo +218 (Go 74, TS 144). openstatus by shape: 333 zod schemas, 158 instances/factory results, 144 array and 113 object literals, 95 drizzle tables/relations, 85 scalar constants, the rest other calls and aliases. All are exported values with no JSDoc; scope kept as specified. About 15 are framework-defined export names (Next.js `onRequestError`, `config`, `onRouterTransitionStart`), filed separately.
- **`5a68d7e` (Go concurrency: a goroutine that calls a receiver method whose map write holds no lock, while other code of the type writes the map) + `41193a4` (parameter-documentation reads nested-brace JSDoc types and `[name]`; TS dynamic-sql-construction skips `query(` written inside a string or comment):** all 7 corpora identical, measured at each commit (r11 at 5a68d7e; r12 at 843943c, which differs from 41193a4 only by the position of one doc comment in ruleRegistry.ts). Evaluation repo 5873 → 5873, no rule moves. Known answer owncast O3: `services/chat/server.go:228` reported at a8125903 ("writes map s.userPartedTimers (in s.sendUserPartedMessage) with no lock held, while "Addclient" also writes it"), gone at the fix a9d579ee. The only other concurrency finding at both commits is in a different file, services/stream/stream.go:147 (a captured-variable write), unchanged.
- **`9506ef4` (Go: a `fmt.Sprintf` argument printed by a numeric verb such as `%d` is a scalar, not text spliced into SQL; pairing is per verb, so a `%s` argument in the same call is still read):** all 7 corpora identical to r12 and the evaluation repo unchanged at 5873. The fix moves only the go-parity fixture: `lifecycle.go:84` (an int `LIMIT %d`) no longer reports, and the new `TagsBy` row (`ORDER BY %s … LIMIT %d`) still reports `sql-injection-risk` on its `%s` column.
- **`ab3c406` + `e45013b` + `dc8022f` (TS: SQL text handed to a non-database function is not a query; only a conclusive not-handle outweighs a SQL argument; only a package-proven root leaves the DB-context gate) and `0cb75b3` (an in-repo import the cross-file provenance does not credit is not DB activity):** measured at `dc8022f` (r18) and `0cb75b3` (r19). blitz, endless-guessing, primer-css, recall-protocol identical to r13; evaluation repo 5873 → 5873, no rule moves. hhra-org and knex are back to their r13 counts after two intermediate moves, both adjudicated: `ab3c406`'s first gate filter dropped every root its minimal environment read as not-handle, which removed knex's `lib/dialects/redshift/transaction.js:13` (`this.query(conn, 'BEGIN;')`, root `trxClient`, no binding) from the cannot-fire diagnostics (206 → 205, restored by `dc8022f`), and also hid hhra-org's `components/admin/users/UserFormPresenter.tsx:25` too-many-queries, a false positive whose real cause is filed and fixed separately (`aeb99e1`, below). `0cb75b3` moves no corpus; on this repo it clears the 10 too-many-queries findings in `src/languages/sql/sqlAst.spec.ts` (calls into the in-repo parser) when the parser module is in the run.
- **`7c8cb18` + `f530435` + `6e4d010` (hardcoded-connection: a URL quoted inside a literal's text is code held as text; an elided `Server=…;Database=` names nothing):** all 7 corpora and the evaluation repo identical.
- **`c3e8ea8` (value-documentation skips exports a framework defines, from a table generated from the installed Next.js):** openstatus value-documentation 1126 → 1121, the 5 being exactly the framework-convention exports there: `onRequestError` in `apps/{dashboard,status-page,web}/src/instrumentation.ts` and `config` in `apps/{dashboard,status-page}/src/proxy.ts`. Route-segment config in `page`/`layout`/`route` files was already exempt by the documentation defaults' filename patterns. Every other corpus and the evaluation repo identical.
- **`aeb99e1` (a prop destructured from a typed props object is classified by its member type; a type from a declared non-database package is not a handle):** all 7 corpora and the evaluation repo identical in count (r20). hhra-org's `too-many-queries` stayed at 25 by a swap, both sides adjudicated: `components/admin/users/UserFormPresenter.tsx:25` (false positive, gone) out, `components/DRITrendsFilterControls.tsx:12` in. The latter's props `{ filters, actions }` used to have no binding and read as ambient globals (not a handle) by accident; bound to their in-repo hook types they read unproven like any typed parameter, and the file's JSX `Select` text was then counted as queries. The cause was the keyword scan, fixed next.
- **`47d2fa4` + `e0d3fc6` + `8a2fdac` + `0bc4204` (a standalone SQL keyword is a query only when it begins a statement: a word boundary; SELECT reads FROM a table, UPDATE names a target, possibly interpolated, then SET; a table-less SELECT counts when written in SQL case and it parses; a SELECT nested in a subquery, CTE body or set operation is part of its statement):** measured at `8a2fdac` (r23) and `0bc4204` (r24, identical to r23). `too-many-queries`: blitz 1 → 0, hhra-org 25 → 13, knex 3 → 1, openstatus 7 → 5, recall-protocol 78 → 69; endless-guessing and primer-css identical; evaluation repo 5873 → 5871 (TS `too-many-queries` 2 → 0). No other rule moves. Adjudicated finding by finding on knex, blitz, openstatus and hhra-org (audits at `aeb99e1` and `8a2fdac`) and site by site on recall-protocol (old vs new scanner over every TS-family file), all false positives: UI components whose JSX `<Select>` tags, `FilterSelect` imports and labels ("Select a role", "Update User") were counted (hhra-org 6, openstatus `data-table-infinite.tsx` `Row`, both evaluation-repo findings); functions whose only matches were comments and log text (hhra-org `queue-worker/src/processing-service.ts` `processUpload`, openstatus `apps/workflows/src/checker/private-location.ts` `updateStatusPrivate`, blitz `packages/codemod/src/upgrade-legacy.ts` step names); knex compiler functions that assemble `ON UPDATE` / `update ${table}` fragments as text (`lib/schema/tablecompiler.js` `foreign`, `lib/dialects/oracledb/query/oracledb-querycompiler.js` `insert`); and report functions that make one `orgTrackerDb.query(...)` call on a statement with several CTE bodies and derived tables, which the old scan counted once per SELECT (hhra-org `src/lib/queries/` `residue-cascades.ts`, `how-risky.ts`, `ukFSAImportsRisk.ts`, `originComparison.ts`, `dri/aggregated/byRiskGroup.ts`, `individualFoodPesticide.ts`; seven more keep their finding at a lower count). recall-protocol's 319 dropped keyword sites are comments, prose, shell text (`apt-get update`) and nested subqueries (`(SELECT COUNT(*) …`, `FROM ( SELECT …`, `UNION ALL SELECT`), each with its top-level statement still counted. `e0d3fc6` and `0bc4204` restored real statements the first cut dropped (a mid-literal statement with backtick identifiers, escaped quotes, `${…}` mid-literal, `select 1` / `select @@rowcount`, `UPDATE ${table} SET`).
- **`6ec5788` (an in-repo value import is not proven non-DB by missing credit) — r25, identical.** `0cb75b3` dropped any DB-activity root imported from an analyzed in-repo module that the cross-file provenance had not credited. That lost the cross-domain fixture's `multi-table-write` true positive on `transferCredits`: `export const db = getDB()` is a handle the provenance does not establish across files, so `db.exec(...)` in `transfer.ts` left the DB-context gate. Found by `fixture-cross-domain.test.ts` (integration), not by the unit suite or corpus counts (r19 had come back identical); bisected with a `dist` built at each commit. The proof now needs the import to name a function the target module declares. All 7 corpora identical to r24; evaluation repo 5871 → 5871. Unit 3634/3634, integration 833/833.
- **`9e30823` (a Go statement held in a variable is one site, the call that runs it) + `6107b26` (a migration tool's own table is not a lifecycle finding) — r26/r27, identical.** All 7 corpora identical at both commits, and the evaluation repo 5871 → 5871 (r25e → r27e). Neither change has a site in these trees: the held-statement duplicate needs a Go `q := "…"` literal assigned once and run by one call where the literal itself also matched a data-access rule, and no corpus reads a tool-owned table (schema_migrations, goose_db_version, river_*, knex_migrations, _prisma_migrations, pgmigrations) under a dependency that declares it. Both are pinned by go-parity rows that fail without the fix (held_sql.go:39/43, repo.go:317).
- **`ce67b59` (a Postgres non-reserved keyword used as a column name parses) — r28, identical.** All 7 corpora identical and the evaluation repo 5871 → 5871 (r27e → r28e). The retry only runs on a postgresql statement the grammar already rejected, and only quotes one of PostgreSQL's 330 UNRESERVED keywords standing as an identifier; no statement in these trees had that shape (20 of the 330 were rejected as a column: at, add, alter, by, call, delete, drop, explain, global, insert, local, nulls, partition, recursive, rename, session, set, show, truncate, update). Pinned by go-parity lifecycle.go:136/:141, which fail without the retry.
- **`7ca65cc` + `9d9753b` (a table an unparsed statement writes or reads gets no lifecycle verdict) — r30, recall-protocol −1, all else identical.** The first version (7ca65cc, measured r29) withheld on any mention of the table in an unparsed statement and wrongly hid real findings: hhra-org read-never-written 11 → 3 and recall-protocol 12 → 9, every one withheld by an unparsed SELECT, which is no evidence of a write. 9d9753b withholds only when the table is the unparsed statement's write target (INSERT INTO / UPDATE / DELETE FROM / MERGE INTO / UPSERT INTO / REPLACE INTO / COPY) for read-never-written, or follows FROM / JOIN / USING for written-never-read, with comments and string literals removed. At 9d9753b: six corpora identical to r28; recall-protocol written-never-read 14 → 13 (strategy_knowledge, read by `SELECT … FROM strategy_knowledge ${filter}`, which the grammar rejects: the finding was false), cannot-fire 232 → 233. Evaluation repo 5871 → 5869: one written-never-read withheld by an unparsed `WITH … (… FROM t …) UPDATE t` that reads it, one read-never-written withheld by an unparsed `MERGE INTO t` that writes it; both findings were false.
- **`34a9778` + `e49c5c0` (hardcoded-secret: a value only served as a response body is published; a masked display value is a redaction) — r31/r32, openstatus −2, all else identical.** r31 (34a9778): openstatus hardcoded-secret 2 → 1, the challenge token in apps/server/src/routes/oauth/index.ts whose only use is `c.text(TOKEN)` in an `app.get` callback (the source says the token is public). r32 (e49c5c0): openstatus hardcoded-secret 1 → 0, apps/web/src/data/demo-data.ts:353 `apiKey: "••••••••••••••••7f2a"`, the masked form a settings screen shows. Both findings were false. Six other corpora identical at both commits; evaluation repo 5869 → 5869.
- **TypeScript class methods (this commit: are function-index rows carrying their class; a call through `this` reaches only that class's method; a method is not a module export):** measured r41a (`bba1da0`) vs r41b, then finding by finding at this commit against `bba1da0` on blitz and recall-protocol. endless-guessing, hhra-org, knex, openstatus, primer-css identical. blitz identical at this commit (938). The first cut (r41b) marked a public method of an exported class as exported, which put methods into the "function exports" sample of `conventions/naming` and added 2 naming findings (2 → 4). A module exports the class, not its methods, so a TS method is no longer counted as an export, and blitz is back to 938. recall-protocol 5282 → 5284, both `conventions/error-handling`, both explained: `src/lib/strategist-manager.ts:469` is the method `setBuildContext`, now indexed, which handles a fire-and-forget promise with `.then(…).catch(() => undefined)` in a directory whose functions mostly use try/catch (the rule already reports functions doing the same); `workers/telemetry-digest.ts:82` is the plain function `aeQuery`, whose `.catch(() => '')` became a deviation because the directory's methods joined the sample and made try/catch established (20 of 21). Evaluation repo not re-measured: it is mostly Go, and Go rows are unchanged.
- **`loop-query` follows a TypeScript call out of the loop (this commit; also: a TypeScript `for` stepping `i += size` walks a `batch`, not data; a loop call counts only in a loop that walks data; a TypeScript cache check makes later queries miss-only; a direct finding on a call that reaches a query elsewhere names it):** measured r43 / r43e at the code of this commit against r41a (`bba1da0`), then finding by finding on hhra-org, knex and recall-protocol. blitz, endless-guessing, knex, openstatus, primer-css identical; evaluation repo 5899 → 5899, no rule moves. A first cut without the batch and data-walk rules added 3 false positives, all fixed before measuring: hhra-org `queue-worker/src/queue-worker.ts:34` and `worker/queue-worker.js:63` (polling `while` loops claiming the next job; the second also ended at an `https.request` the query set counts as a database call) and knex `scripts/stress-test/mysql2-sudden-exit-without-error.js:76` (a `while (true)` stress loop). hhra-org `loop-query` 13 → 15: `src/lib/queries/organizations.ts:201` calls `getDescendants`, which queries once per tree level, for each of a user's organizations (real); `queue-worker/src/processing-service.ts:81` calls `processBatch` per batch inside a loop over workbook sheets, and `processBatch` inserts per row (already reported at its own loop, line 167; literally true, low value). recall-protocol `loop-query` 156 → 232 (+80, −4): the 4 removed are chunked loops whose query handles one batch (`persist.ts:89` `c += CLAIM_CHUNK`, `fts-repair.ts:42` `offset += chunkSize` with `LIMIT ? OFFSET ?`, `verify-thesis-invariants.ts:77` `i += 50`, `cleanup-impossible-builds.ts:140` `i += chunkSize`); the 80 added are calls per item reaching a D1 query (sampled against source: `process-strategies.ts:131` `resolveHero` per slug, `generation-gap-drain.ts:273` `enqueueJob` per row, `:283` `claim` once per pass up to `maxPerTick`), 2 of them reaching a query already reported in its own loop, as in hhra-org. 38 existing direct findings now name the query their call reaches. `conventions/error-handling` +2 is the class-method change above.
- **A one-word lowercase transaction marker is not SQL evidence (`res.on('end', …)`; this commit):** measured r44 / r44e against r43, then finding by finding on knex and recall-protocol against `3574c07`. endless-guessing, openstatus, primer-css identical; evaluation repo 5899 → 5899, no rule moves; blitz and hhra-org findings identical, with cannot-fire +1 each (a stream receiver no longer proven a handle). knex `loop-query` 6 → 3, `unresolved-query` 6 → 2, cannot-fire 206 → 215; recall-protocol `loop-query` 232 → 229, cannot-fire 233 → 235. Every removed finding was false, each from a stream whose `'end'` event proved it a database handle: knex `lib/dialects/pgnative/index.js:27` and `lib/dialects/sqlite3/index.js:181` (`rows.forEach((row) => stream.write(row))` after `stream.on('end', resolver)`), `lib/dialects/oracledb/utils.js:191` (`lobProcessing(lob.stream)`); recall-protocol `scripts/analyze-stadium-screenshots.ts:503`, `:778`, `:890`, whose call chains ended at HTTP posts in `screenshot-pipeline/pile-insert.ts` (`postJson`, a `res.on('end')` reader), not queries. knex's real transaction statements are written `'BEGIN;'` and still prove their handles.
- **loop-query skips a TypeScript loop call on a branch for one key, or in a transaction (this commit):** measured r45 / r45e against r44. All seven corpora and the evaluation repo are identical (5899). The change moved only this repository's self-audit: 4 loop-query findings → 0. `analyzers/universal/UniversalConventionsAnalyzer.ts:210` (a `case 'usage-pair':` on a Map key, so it runs once) is clean by the one-key branch rule. `codeIndex/functionIndex.ts:214` and `ledger.ts:1416` (loops inside `db.transaction(…)`) are clean by the transaction rule. `styles/styleIndexer.ts:205` was real (a commit per changed file) and was fixed by one transaction around the per-file loop.
- **Drizzle builder access is recorded as schema usage (this commit):** measured r47 / r47e against r45, then finding by finding on openstatus and hhra-org against `dd2b953`. blitz, endless-guessing, knex, primer-css, recall-protocol identical; evaluation repo 5899 → 5899. The Drizzle adapter had never run in an audit (Prisma, registered last, owned every `.ts`/`.js` extension), and the lifecycle rules skipped ORM-declared tables. openstatus cross-domain 0 → 10, each checked in source: `multi-table-write` ×6 (`services/src/import/phase-writers.ts:418`, `:613`, `member/internal.ts:41`, `monitor/delete.ts:46`, `:121`, `user/delete.ts:187`, each writing 4–5 tables in one function, as raw SQL is judged); `written-never-read` `check` (`apps/server/src/routes/v1/check/http/post.ts:62`) and `feedback` (`packages/api/src/router/feedback.ts:33`), written once and read nowhere; `notification_dead_letter` (`apps/workflows/src/checker/outbox.ts:400`), read only in test files the default config excludes; `read-never-written` `monitor_status` (`apps/server/src/routes/v1/monitors/run/post.ts:108`), written only in test files. hhra-org `read-never-written` 11 → 14: `data_access_log`, `processed_certifier_data`, `data_sharing_agreements`, read by application code and written nowhere in the repo. False positives found while measuring and fixed before pinning: a renamed import (`organizations as organizationsTable`), a library's table object (`usersSync` from drizzle-orm/neon), a file whose `db` comes from a workspace package (its writes were dropped by the DB-context gate), a write inside a callback counted twice, a table handed to an auth adapter (`usersTable: viewer`, now a facade), and relation reads (`with: { components }` → `page_subscriber_to_page_component`). The Prisma adapter's match is anchored to the call's own callee (it read `prisma.user.findMany()` inside test strings); r48 at the final commit is identical to r47 on every corpus.
- **Duplication rules compare code across files (this commit):** measured r49 (first cut) and r50 / r51e (this code) against r48, then finding by finding on every corpus that moved. endless-guessing and primer-css identical. Only `dry/duplicate` and `dry/structural-similarity` move; every existing finding is unchanged (the per-file passes run as before, and the cross-file arms skip any block they reported). recall-protocol 5357 → 5785 (`dry/duplicate` +273, `dry/structural-similarity` +155); openstatus 4890 → 5207 (+115, +202); blitz 938 → 999 (+49, +12); hhra-org 1155 → 1212 (+3, +54); knex 88 → 104 (+4, +12); evaluation repo 5899 → 6080 (`dry/duplicate` Go +3 / TS +13, `dry/structural-similarity` Go +72 / TS +93). Classes, sampled against source:
  - Real copies across directories, the case the rule exists for: recall-protocol `scripts/*.ts` copied into `src/ops/` (335 of its 457: ~1,000-line scripts differing by ~40 lines, e.g. `seed-d1`, `sync-roster`), a rate-limit helper verbatim in two API routes (`fan-creations/index.ts:16`, `upload.ts:14`); openstatus components shared file for file by the dashboard and status-page apps (`forms/form-card.tsx`, `data/metrics.client.ts`, byte-identical layouts), `_cron.ts` copied into `workflows/src/cron/checker.ts`, Go `shouldSample` copied from `apps/checker/cmd/server/main.go:32` into `private-location/internal/logs/logs.go:9`; knex stress-test scripts and dialect code copied between drivers; hhra-org query and service modules; the evaluation repo's view helpers copied between screens.
  - Deliberate copies, real by the rule and excludable through `excludePatterns`: blitz's generator templates beside the example apps they mirror (29), and its integration-test apps (17). No path is hard-coded.
  - Generated files: 44 evaluation-repo findings in 27 TypeScript files under a `generated` directory whose free-form headers say so; no authority marks them (no Go marker, `git check-attr linguist-generated` unspecified), the same policy and file set as `62c4288`.
  - Field-by-field mapping literals: about 10 structural findings (eval 3, openstatus 4, recall-protocol 2, hhra-org 1), two loops building different messages field by field. Their skeletons repeat one bigram per field, and Jaccard over bigram sets ignores repetition, so any two look alike. The per-file pass shares it; filed as its own card.
  - Fixed before pinning: the first cut (r49) reported 86 blocks twice, as an exact copy and as similar to a third file (openstatus 40, recall-protocol 29, blitz 14, knex 3); a block with an exact copy in an earlier file is now `dry/duplicate`'s alone.
  Cost: `dry/structural-similarity` over recall-protocol's 116,150 code-block facts (all 1,494 tracked source files) takes 194–195 ms against 105–111 ms per-file only (interleaved runs), about 1.8×. A size-window first cut took 960 ms (9.3×); candidates now come from an index of each block's rarest skeleton bigrams (prefix filtering), which keeps every pair at or above the threshold.
- **Structural similarity counts repeated fields and lines of code (this commit):** two precision fixes found by the cross-file arm reporting our own source. Skeleton bigrams carry an occurrence number, so the Jaccard is over multisets; and the line floor counts lines of code, with template text (not its `${…}` interpolations) not counted. Measured r53 (`820cad7`) against r50 / r51e, finding by finding on knex and hhra-org. Only `dry/structural-similarity` moves; every other rule's count is identical on all seven corpora and the evaluation repo. blitz, endless-guessing, primer-css unchanged; hhra-org 1212 → 1195 (−17: 19 removed, 2 added); knex 104 → 103 (−1: 3 removed, 2 added); openstatus 5207 → 5187 (−20); recall-protocol 5785 → 5754 (−31); evaluation repo 6080 → 6023 (Go 174 → 157, TS 274 → 234). Classes, sampled against source:
  - Removed, differently sized field lists that only repeated one shape: a 15-field and an 8-field spreadsheet-row mapping (hhra-org `queue-worker/src/parser-service.ts:53` / `:109`), table column-definition lists naming different columns (hhra-org `hooks/use*Columns.ts`), and knex schema-parser and trigger helpers of the same kind. This is the "field-by-field mapping literals" class the cross-file entry above filed as its own card.
  - Removed, template-only scaffolding: two functions that each `return` a different multi-line SQL text read as 100% similar because the skeleton reads a template as one literal (hhra-org `queryBuilders.ts:128` / `:164`, `how-risky.ts`, `foodPesticideList.ts`).
  - Added, real clones the multiset now weighs: knex `joinclause.js:128 onBetween` / `querybuilder.js:659 whereBetween` (two asserts and a push, the same method twice), and two `mssql-querycompiler.js` builders.
  - Fixed before pinning: the first cut of the floor (`b33da5c`, r52) collapsed each backtick literal whole, interpolations included, and dropped four real knex clones whose code sits in `${…}` (`oracledb-querycompiler.js` `jsonSet` / `jsonInsert`, `jsonRemove` across mysql / mssql / oracledb, redshift / cockroachdb). r53 restores all four; a test pins the shape.
- **`silenced-check` (new rule, edit-scoped: an edit that adds a suppression with no reason — a bare `@ts-ignore`/`@ts-nocheck`/`@ts-expect-error`, an `eslint-disable` with no ` -- ` description, a Go `//nolint` naming no linter — or that focuses or skips a test with no comment saying why) and edit-scoped rules (this commit):** a rule marked `judgesEdits` keeps, in a `changed` audit, only findings on lines the edit added against the base (`HEAD`, or the `git:<ref>` scope's ref; a file git does not track is added whole). In a full audit, or with no git base, it does not run and its coverage row is `notApplicable` with that reason. Full-audit counts are therefore unchanged on every corpus. Measured before the rule was edit-scoped (r54 / r54e at `964aa9a`, a full audit): every other rule identical on all seven corpora and the evaluation repo, and the rule's own whole-file counts were blitz 36, openstatus 47, recall-protocol 21, knex 13, endless-guessing 2, hhra-org and primer-css 0, evaluation repo 200 (TS). Sampled against source, the detector is right by its definition: bare `@ts-ignore`/`@ts-nocheck` (blitz `packages/blitz/src/cli/utils/next-console.ts:215`, `integration-tests/utils/wd-chain.ts:1`), `it.skip` with no reason (knex `test/integration2/transaction/set-readonly.spec.js:37`), bare `@ts-expect-error` in type tests (knex `test-tsd/tables.test-d.ts:126`, openstatus `packages/notifications/pagerduty/src/index.test.ts:123`). Reporting those whole-file would block every edit to a file that already holds one; that is why the rule judges edits. Most of the rest are in generated files: 25 of openstatus's 47 are `/* eslint-disable */` in protoc-gen-es output (`packages/proto/gen/ts/**/*_pb.ts`, headed `// @generated by protoc-gen-es`), and about 140 of the evaluation repo's 200 are in generated TypeScript whose header says do not edit. Neither header is one GitHub Linguist's generated-file detection recognizes (it has no `@generated` rule), so by the policy recorded with `62c4288` these files stay analyzed and a project excludes them with `.gitattributes` `linguist-generated`. Linguist's TypeScript/JavaScript/Go detectors we do not port yet (ts-proto, JS protobuf, jison, PEG.js, CoffeeScript, go-to-protobuf) match no file in any corpus.
- **`type-escape` (new rule, edit-scoped: an explicit `any`, a double cast, a non-null assertion, or a Go type assertion without its `ok` result; this commit):** edit-scoped, so a full audit reports it notApplicable and full-audit counts are unchanged on every corpus. Detector precision sampled with a read-only pass over tracked `.ts`/`.tsx`/`.go` files: openstatus (2,893 files) 109 double casts, 43 `any`, 29 `as any`, 25 `!`, 6 Go assertions; knex (37 TypeScript files) 430 `any`, 2 `as any`. Samples are right by the authorities' definitions: openstatus `apps/checker/checker/tcp.go:40` `err.(*net.OpError).Timeout()` (panics on any other error type, forcetypeassert's case), `packages/ui/src/lib/data-table-filters/store/adapters/memory/index.ts:68` `as unknown as Partial<T>`, knex `types/index.d.ts` `any` parameters (no-explicit-any reports declaration files too). Those counts are why the rule judges edits: whole-file, it would block every edit to those files.
- **`work-marker`, `debugger-statement`, `debug-print` (new rules, edit-scoped; this commit):** a full audit reports them notApplicable, so full-audit counts are unchanged on every corpus. `debugger-statement` declares Go and Lua `inapplicable: no-debugger-statement` (a new language-property reason: neither language has the statement). Demonstrated in a scratch repo: an edit adding `// HACK:`, `debugger;`, `console.log(x)` and Go `fmt.Println` gets one finding each on its line; the committed `// TODO` and the added `console.error` are not reported.
- **r55 at c38e800 (`stub-body`, `empty-catch`; whole-file) vs r54 at 964aa9a, exact to zero residual:** blitz 1035 → 1001 (−36 silenced-check, +2 empty-catch); endless-guessing 250 → 248 (−2 silenced-check); knex 116 → 104 (−13 silenced-check, +1 empty-catch); openstatus 5234 → 5187 (−47 silenced-check); recall-protocol 5775 → 5766 (−21 silenced-check, +8 empty-catch, +4 stub-body); hhra-org 1195 and primer-css 21 unchanged. Two named causes. (1) `silenced-check` became edit-scoped at 0549fd4, after r54 was measured, so a full audit reports it notApplicable. (2) The new placeholder rules: each sampled finding is right by its authority. blitz `packages/blitz-auth/src/server/auth-sessions.ts:1190` and `packages/blitz-next/src/index-server.ts:302` are `catch {}` with no comment (no-empty). knex `lib/migrations/migrate/Migrator.js:574` is `catch (e) {}`; the detector's other 4 knex hits are under `test/`, which the corpus config excludes. recall `scripts/count-hero-queries.ts:54-55` are `exec()`/`dump()` that only `throw new Error("not implemented")`. No other rule moved.
- **r56 at aa6d8a1 (`test-environment-branch`, whole-file) vs r55 at c38e800, exact to zero residual:** blitz 1001 → 1004 (+3) and openstatus 5187 → 5193 (+6); the other five corpora are unchanged and no other rule moved. blitz: `packages/blitz-next/src/index-server.ts:253` `NODE_ENV !== "test"`, `packages/blitz/src/utils/index.ts:152` `JEST_WORKER_ID`/`VITEST_WORKER_ID` (one line, one finding), `packages/generator/src/generator.ts:466` `NODE_ENV === "test"`. openstatus: `packages/api/src/trpc.ts` (3 NODE_ENV test branches), `packages/api/src/env.ts:45` `skipValidation: process.env.NODE_ENV === "test"`, and 2 more in the same packages. Each reads a runner's documented test marker in non-test code. `unreachable-code`/`constant-condition` are edit-scoped and do not move full-audit counts.
- **Committed dotenv files are read for secrets (`env` format) vs 50b3b86, exact to zero residual:** blitz 1008 → 1016 (+8 hardcoded-secret); knex 104, primer-css 21, openstatus 5195, recall-protocol 5759, hhra-org 1190 unchanged, and no other rule moved. The 8 are one value: the same 32-character random `SESSION_SECRET_KEY` committed in `integration-tests/{auth,auth-with-rpc,get-initial-props,middleware,next-13-app-dir,no-suspense,react-query-utils,trailing-slash}/.env`, line 1. Test-only, but real-looking key material in the repository, which is what the rule reports; the env-file message says to replace a deliberate test value with an obvious placeholder. openstatus's 2 `.env.docker*.example` files set `AUTH_SECRET=your-random-secret-here-min-32-chars`, which the first cut reported; the fill-in-instruction check (plain words, numbers of at most three digits, one fill-in word such as `your`/`here`) reads it as a placeholder, and it removes no earlier finding on any corpus (hardcoded-secret lines otherwise identical on all six).
- **invalid-json reads JSONC configs and anchors real errors vs 93352a9, exact to zero residual:** openstatus 5195 → 5193 (−2 invalid-json); blitz 1016, knex 104, primer-css 21, recall-protocol 5759, hhra-org 1190 unchanged, and no other rule moved. The 2 are `apps/dashboard/tsconfig.json` (a `//` comment, line 22) and `turbo.json` (a `//` comment, line 4): TypeScript and Turborepo both document comments in those files, which now parse as JSONC. hhra-org's `test-results.json` is a 0-byte file and is still reported, now as "is empty". invalid-json is decided from the parse itself, so a valid array or number document is no longer reported (no corpus held one).
