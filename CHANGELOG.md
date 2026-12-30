# Changelog

All notable changes to the Code Auditor MCP project.

## [5.8.1] - 2026-12-29

5.8.0 was published from main's release commit, before the `feat/eval-precision` work below was merged. This release is that work: the fixes from reading findings against real source since then, the daemon CPU fixes, and documentation rules for TypeScript types.

### Changed

- **One method-count key: `solid.maxMethodsPerClass`.** `solid.classMethodsThreshold` is retired. It shadowed `maxMethodsPerClass` (both defaulted to 20 and the rule read `classMethodsThreshold` first), so setting `maxMethodsPerClass`, the key the MCP guide documents, did nothing. A config that still sets `classMethodsThreshold` is refused with a message naming `maxMethodsPerClass`; rename the key (and its `rationales` entry).
- **The MCP whitelist is retired.** No check has read whitelist entries since name whitelists were dropped from the SOLID analyzer, so `config` `whitelist_list` / `whitelist_add` / `whitelist_update` / `whitelist_detect` and `index sync`'s auto-whitelist suppressed nothing. They are removed: a call to one is refused with the list of valid actions. The workflow guide no longer recommends them. To silence one finding, dismiss it by fingerprint; to change a threshold, use `config set` with a rationale. Whitelist rows in an existing index are still read when it is upgraded.
- **MCP `config set` takes a `rationale`.** A config that changes a threshold now needs one, and it is stored with the config. Without it, every later audit failed the threshold-rationale check.
- **Every MCP audit path indexes and maps the same way.** `audit run`, `audit health`, `audit start` jobs, the UI's audit and `--auto-index` each carried their own copy of the function sync and code-map step. They now share one: the sync writes every file in one transaction (only jobs did before), and `audit health`'s code map goes to depth 10 like the others (it used 8).

### Fixed

- `changed --json` on a file outside the project spells it one way (absolute) in every finding. Invariant findings used to spell it `../outside/x.ts` beside the other analyzers' absolute path.

- Documentation: `return-documentation` asks for `@returns` on a TypeScript function that returns a value without annotating its type (`return { path }`, an arrow's expression body). It used to fire only when a return type was written. A bare `return;` or a nested callback's `return` doesn't count.

- Documentation: an exported TypeScript interface, type alias or enum needs a doc comment, as an exported Go type already did. It is reported as `class-documentation` (high), and `requireClassDocs: false` turns it off along with class docs. Expect new findings on TypeScript projects with undocumented exported types; this repository had 292, now documented, plus 29 unused types deleted.
- Documentation: an accessor pair (`get value` / `set value`) is one member. A doc on either accessor documents both, as TypeDoc merges them, and an undocumented pair is reported once instead of twice.

- Go invariants: a `module-boundary` crossed through the module path (`web/` importing `example.com/app/db`) is reported. Go imports were never resolved to files, so the rule did nothing on Go with no diagnostic. A `naming` rule judges exported constants (`const MaxConns`, grouped `const ( … )`) and every name of `var A, B = …`.

- Invariants judge files a path profile takes out of analysis (`excludeFromAnalysis`). Their import and export data came from the function index, which skipped those files, and the rule engine dropped a file without data silently, so an `import-ban` or `module-boundary` there never fired. Invariants ignore path profiles, as documented.

- A path profile's `overrides` now set the rules' thresholds for the files it matches (`"maxLinesPerMethod": 50` under `src/**`, `"requireFunctionDocs": false` under `scripts/**`), including turning on a rule the project turned off. They reached no rule before: the config was accepted, `config effective` displayed it as applied, and every file was judged with the project's thresholds. An override no analyzer reads (a misspelt key) or of the wrong kind is refused, naming the profile and key.

- A documentation rule turned off in config (`requireFunctionDocs: false` for `function-documentation` and `method-documentation`, `requireClassDocs: false` for `class-documentation`) reports `notApplicable` naming the setting. It reported `clean`, as if it had judged every function and found nothing. Rules declare such a switch with `disabledBy`.
- A doc comment with a placeholder line keeps the sentence after it when that sentence opens with a code span, quote or digit (`` `id` must be non-empty. ``). Only a line opening in lowercase continues the placeholder.

- Function index rows keep their signatures: each TypeScript and Go function's parameters (name, declared type, optional, default) and its declared return type. Every row was stored with no parameters and no return type, so search results and `search definition` showed none. A TypeScript parameter with a default (`c = 2`) now reads as optional.

- Search applies excluded terms (`-word`) and a call's `filters` before it pages. They ran after LIMIT/OFFSET, so a page came back short or empty while later functions matched, and `totalCount` counted functions they drop.
- A directory `index sync` (CLI and MCP) in which files failed to parse answers `success: false`, its message counts the files missing from the index, and the CLI exits 1. It answered `success: true`, "Synced N files".

- MCP `audit run`, `audit health`, `audit start` and the shared audit tool refuse a run that did not complete: when the pipeline threw, or `.codeauditor.json` holds an invalid rule, they now answer with a tool error naming the cause. Before, they answered `success` with the partial findings and a health score; the CLI already exits 1 for both.
- An analyzer setting of the wrong kind (`"30"` where a number belongs, a string where a list of patterns belongs) is refused by `.codeauditor.json` loading, `analyzerConfigs` on a call and MCP `config set`, naming the key, the kind it takes and its default. Before, it was stored and then silently replaced by the default, or crashed the analyzer.

- `flaky-mask`: a `retry`/`retries` key counts as a test's options only when a call's `(` directly encloses its object. An object in a test's table of cases (`[ { retries: 2 } ]`, inline or expanded) is no longer reported as a retry added to the test. An errgroup goroutine handed a call that returns its function (`g.Go(worker(ctx))`) is now recognised.
- A doc comment that glues a placeholder marker to the declared name (`// Stub: fill in.` above `func Stub`) is still read as a placeholder; only the name followed by a space opens a doc.

- When a session is opened on a plain folder of several repositories (no `.git` or `.codeauditor.json` of its own), the plugin's audit hook judges an edit in the repository holding the file instead of the whole folder, which rooted the daemon at all of them. A session on a repository is unchanged.
- A file the daemon's watcher sees change while a re-audit is already running is queued for the next one; before, it was dropped, and the hook kept reading the file as stale and passing silently.
- **The daemon no longer pegs the CPU indefinitely.** Three defects combined to keep a daemon at 100% CPU for days on a large root:
  - Only client contact (a hook's request, a socket or LSP connection) now resets its idle timer. File changes it watches and its own audits no longer do, so a daemon nobody asks exits at `daemon.idleTimeoutMs`, even while its tree keeps changing.
  - The first audit now has a limit, `daemon.seedTimeoutMs` (default 15 minutes). Past it the run is recorded as a stall, and hooks report it as a broken run naming the root and how to narrow it with `includePaths`/`excludePaths`. No new daemon is started into it: an editor's or hook's start refuses while the stall is recent (an editor restarts a server that exits, so it would loop), and an explicit `code-audit daemon start` still retries.
  - The watcher counts only files the audit actually reads, by the same rules as discovery: build output such as `dist/`, gitignored trees and excluded globs no longer trigger re-audits.

- `function-documentation` now judges an exported arrow or function expression (`export const f = () => …`), finding its doc above the declaration. Before, no documentation rule saw the commonest modern form of exported function.
- A doc comment above a member's decorators (`/** … */ @Log() get()`) documents the member, and an overloaded function's or method's doc on its first signature documents the implementation; neither is reported as missing.
- An ECMAScript `#private` method is not judged as public API by `method-documentation`.
- A doc comment written in a non-Latin script (Cyrillic, Japanese) is no longer read as saying nothing, and TSDoc's block `@inheritDoc` counts as the overridden member's doc.
- A Go doc comment that opens with its function's name is never read as a placeholder, even when the name is `TODO` (as in `context.TODO`).
- For a doc comment that says nothing, the suggestion now says to replace that comment rather than insert another above it.
- `changed` on a git project with no indexed functions (a types-only package, a CSS- or SQL-only repo) judges git's changed files instead of exiting 1 with "Cannot determine what changed"; that message now names the real remedies.
- `changed <paths>` reads a relative path against the current directory first (as a shell user means it), then against the `-p` project; a directory among the files (a submodule in a `git diff --name-only` list) is skipped with a note, and only a list of directories alone is refused.
- `weakened-test`: a removed test whose title shares only a leading verb with a dropped helper (`gets the tax` beside a dropped `getRounded`) is reported again.
- `flaky-mask`: an `http.Client{…}` timeout is excused across gofmt's multi-line form and nested braces, a type merely named `Client` no longer is, a method named `Go` counts as a goroutine only when handed a function, and Vitest options expanded over lines after a test body are caught.
- An MCP one-file audit of a file that is itself a symlink audits the file it names (it audited nothing).
- Invariant findings in a declared-generated file are dropped like every other finding, as the `generated-excluded` diagnostic says.
- **Invariants always gate, path profiles or not.** A profile with `excludeFromGate` (meant for tests, fixtures, legacy code) took invariant findings in its files out of the gate too, so `changed` exited 0 on a critical invariant. Built-in rules' findings there are still held out.
- **A `.codeauditor.json` that is not a settings object fails the run.** Malformed JSON, `"rules"` given as an object, or a top-level array were read as no config, silently switching off every invariant; they now exit 1 saying what to fix, like an unknown key.
- **Invariant rules read Go.** `import-ban` and `naming` judged no `.go` file (its imports and exports were never collected for a language without a module system). An `ast-pattern` rule with `"language": "go"` is refused when the config is read, naming the kinds that do read Go: its parser has no Go grammar, so the rule could never run.
- **`changed` judges what it is pointed at, or says it cannot.** A directory is refused (exit 1, saying to pass its files); a relative path is read against the project `-p` names, not the current directory; a bare run with no git work tree and no index exits 1 instead of reading as clean.
- **deprecated-call (Go): a parameter of a function type** (`keep func(strings []string) bool`) no longer shadows the package of that name in the function body.
- **A file with a very large array no longer crashes the audit.** Tree walkers spread a node's children into one call, which overflowed the stack near 100k elements (`RangeError` from `audit` and `index sync`); four walkers now push in a loop.
- **weakened-test: what a removed test calls is not read as naming anything.** `getTax(10)` shares `get` with a dropped `getRounded` without naming it, while the title of `it('applies the discount', () => expect(applyDiscount(100))…)` still names a dropped `./discount`.
- **Workspace packages are found at any depth.** Workspace patterns are matched segment by segment (`packages/**`, `packages/*/*`, `apps/*/packages/*`, `pkg-*`), and pnpm-workspace.yaml's flow style (`packages: ['a/*']`) is read, so a deleted test of a nested member isn't excused as a library's.
- **MCP: auditing one file through a symlinked path audits it.** Its directory is resolved like the project root (macOS `/tmp` is `/private/tmp`); it audited 0 files and reported health 100. A file that is itself a link is audited in the project that names it.
- **flaky-mask: a sleep that waits out a TTL set in an options struct is excused** (`New(Config{TTL: 10 * time.Millisecond})`), but a client's own timeout (`http.Client{Timeout: …}`) is not an expiry; an errgroup's or WaitGroup's `g.Go(…)` before the sleep is a goroutine the sleep waits for. A retry policy a test builds as a value (`const policy = { retries: 3 }`) is not a test retry; Vitest's trailing options (`}, { retry: 3 });`) are.
- **dropped-error: an object bound first and exported by name exports what it holds** (`const api = { load }; export default api`), and `.finally(…)` passes a discarded chain through (`void x.catch(() => null).then(…).finally(…)`).
- **Legacy project configs re-keyed to the root keep the newest config of each analyzer,** not every config of whichever old spelling stored the newest row.
- **import-form reads comments, template text and multi-line strings (Go raw strings) from the parse tree.** The hand scanner took a backtick in JSX text (`<kbd>`</kbd>`) or in a regex after `)` for a template's start and lost every import after it.
- **Styles: a converted length is rounded to 1/10000 px.** mm/cm/in/pt sizes carried the conversion's float error, so `2.54mm` was reported off a `9.6px` scale step and messages printed `9.600000000000001px`.
- **performance: a memo component imported under another name** (`import { Row as Line }`) is the memo one; the module's own name is checked, not the local one.
- **React: the component-cycle check is removed.** Its findings never reached a report (a placeholder file path), and once anchored each one only repeated circular-dependency's finding for the same import cycle (a component counts as a dependency only when imported), plus a broken one-component cycle.
- **dropped-error: two excuses narrowed.** A `.catch` default whose chain is returned through a `.then` (`return write().catch(() => null).then(() => true)`) reports a failed write as success; only a chain whose own result is discarded (`void Promise.race([…]).then(() => leave())`) leaves the default unread. A local function an export statement reaches (`export const api = { load }`) is exported: its callers elsewhere read the value.
- **harness-tampering: two excuses narrowed.** A wrapper that calls the saved original must also return its result, unless the builtin returns nothing (`console.*`): `Date.now = () => { origNow(); }` makes every clock read `undefined`. A load-time `process.argv[2] === '--verbose'` is a flag read and no longer makes a library module count as a program.
- **deprecated-call (Go): a type switch alias or a `select` receive named like a package shadows it.** `switch ioutil := x.(type)` and `case ioutil := <-ch:` declared names the package check never saw, so a method called on the local read as the deprecated `ioutil.ReadFile`. Each case clause is now its own scope, as in Go.
- **flaky-mask: three excuses narrowed.** A Go sleep no longer counts as waiting out a deadline the test set when the shorter duration above it is a struct field (`http.Client{Timeout: …}`), or when the function starts a goroutine before it (`go Start(addr)`: the sleep waits for it). A Go method taking `*testing.T`, or any method of a `…Suite`, is a test helper, not a fake whose sleep simulates work. A retry option Prettier puts on its own line (`it(\n  'long name',\n  { retry: 3 },`) is read against the test call it is an argument of.
- **weakened-test: two excuses no longer hide a changed function's deleted test.** A removed test counted as testing a feature the edit dropped whenever its module dropped any import of a deleted file (inlining `./round` excused removing `computes tax` while the rate changed); it must now name what was dropped, in its text or its file's name, with a word that is not the surviving module's own. A package of the project's own workspace (`@acme/pricing` in a monorepo) is project code: a test of it deleted together with its fixture was read as testing only the deleted fixture.
- **`changed --json` arrives whole through a pipe.** On macOS a pipe is written asynchronously and the CLI ends in `process.exit`, so a hook reading the report through a pipe got its first 64 KB, cut off mid-JSON, exactly when the gate exited 2 for a blocking finding (knex: 64 KB of a 320 KB report). The CLI now writes stdout and stderr synchronously; `verify:dist` checks a 170 KB report through a pipe.
- **MCP: project settings saved by an older version are kept.** Project configs are now keyed by the project root, so one saved under another spelling of the project (a symlinked path such as macOS `/tmp`, or a subdirectory) was silently ignored and could not be reset. The index re-keys such rows to the project root when it opens; where the root (or a newer spelling) already has a config for that analyzer, the newer one stands.
- **MCP: `audit run` and `audit health` of one file audit that file.** Given a file as `path`, both took the file as the project root, discovered nothing, and reported a clean run over 0 files. Every audit entry (`run`, `health`, `start`, the shared handler) now resolves the path one way: a file is audited alone, from its project's root, so the project's `.codeauditor.json` applies to it (before, `audit start` ran it from the file's directory and missed the project's rules).
- **Second review of the edit-rule excuses and markup tokens.** A second independent review found more gaps, now fixed:
  - harness-tampering read a top-level `function` body as running at load (its argv read hid a `process.exit`). It now recognises `parseArgs` however node:util is reached (`require`, `util.parseArgs`, an alias).
  - weakened-test counts the setup a removed `describe`/`beforeEach` gave its own tests, never the next suite's. An assertion on a kept project import, called directly or as a receiver (`fmt.price(2)`), is still the subject. An `import x = require()` line no longer swallows the imports after it.
  - A catch-all tsconfig `"*"` path makes a specifier project code only when a target holds it as a file (`utils` → `src/utils.ts`), not every package; this affects library-binding, undeclared-import and deleted-subject detection.
  - A custom property in one `styled.div` body is that element's own, not a project token.
  - Tokens in a `<style>` block or global style are read with the CSS grammar, exactly as in a stylesheet: nested rules and at-rules (`:root { @media (dark) { & { --ink: … } } }`) are overrides, and a comment holding `;` above a rule no longer corrupts its selector.
  - Svelte's `:global(:root)` is a base selector.
  - `@container`, `@scope` and `@starting-style` mark a token as conditional.
  - flaky-mask's absence excuse also takes `.toHaveBeenCalledTimes(0)` and negated `CalledWith` matchers, not `.not.toHaveBeenCalledTimes(1)` (which allows two calls).
  - A JavaScript converter (`convert.js`) counts as converting a wire type again; JavaScript names no types.
  - weakened-test no longer takes a name a project `test-utils` hands on from a testing package (`export * from '@testing-library/react'`, or importing and exporting `render`/`screen`, aliased or not, under `__tests__/` too) for the code under test. A module's own code stays the subject, even beside a package re-export.
  - weakened-test gives a describe block's `beforeEach` to every test in it (only the first got it), never to the next block's tests, and ends a one-line test at its own closing bracket. A removed one-line test (`it('adds', () => expect(total).toBe(4))`) is now counted as a removed assertion.
  - A global style token after a destructured interpolation in the same rule (`--a: ${({ theme }) => theme.a}; --ink: #eef4f9;`) is read again.
  - TypeScript `export { a, b as c }` clauses, `export * from` and `export * as ns from` now all reach the export list (an export clause was read as no exports, and only its first name was kept). A naming invariant judges a clause-exported name, reads `export { Panel as default }` as Panel's default export, and leaves a barrel's re-exports to the file that declares them.
  - A tsconfig `"*": ["node_modules/*"]` target leaves packages packages, and the catch-all probe is cached briefly.
  - weakened-test reads every removed line of a test that stays (a partial removal was cut at its first balanced line), opens a ``test.each`…` `` table test as a test of its own, ignores brackets in comments when finding a test's setup, and counts a removed one-line test with a block body (`it('x', () => { expect(a).toBe(1); })`).
  - A test-utils module's own code stays the subject through a namespace or default import, behind a project `export *`, or behind a tsconfig alias to project code.
  - A naming invariant judges a name only a barrel gives (`export { a as B } from`, `export * as ns from`), and a kind-scoped rule sees a function exported through a clause as a function.
  - A `{` in a string inside a CSS-in-JS interpolation no longer swallows the rest of the template.
  - A function or class exported through its file's own clause (`function f() {}` … `export { f }`, `export default f`) counts as exported everywhere, as `export function f` does. shadcn-style `export { Input }` wrappers now count for raw-element, and two same-named wrappers (`Button` in two files) are a tie the rule no longer resolves to the wrong file.
  - raw-element: a wrapper that pins no `type` is a text field, so it no longer claims checkbox, radio, range, file, color, hidden or button inputs.
  - raw-element counts each render toward the component its file imports, through tsconfig aliases too, so of two same-named wrappers the one the project uses is named (a tie stays quiet). A tag held in a local (`const Comp = asChild ? Slot : "button"`, shadcn's Button) counts as rendering that element.
  - export-shape no longer asks a file to make a second export its default when another export already holds the slot (a page's `getServerSideProps` beside the page).
  - export-shape: a function exported both by name and as the default conforms to either folder convention.
  - A default export's binding is recorded as what it truly is: an identifier (`export default x = Button` reads the assigned value) or a named function/class expression; any other default, `styled.button\`…\`` or `Kit.Link` included, is `*default*`, so a default that exists is never mistaken for one that was not seen. A wrapping call is recorded as `*default*` with the bindings it may `wrap`, nearest first (its arguments, then its callee call's or the call a method is chained on, as in `styled(Button).attrs({})\`…\``; an anonymous function as `*default*` only when it renders JSX, never a style callback), read only by raw-element, which takes the first that is an anonymous component or a component the file declares, exported or not (`withLoading(LinkButton, Button)` wraps a local LinkButton).
  - raw-element resolves each import the way ECMAScript's ResolveExport does, per question: same-file renames (`export { Button as KitButton }`), barrels that import then export (`import { Button } from './Button'; export { Button }`), `export { … } from` and `export *` all reach the declaring component (a name two `export *` provide is ambiguous and reaches neither, also through a cycle; a rename that comes back through an `export *` cycle resolves; an explicit `export { X } from` whose target lacks X is not answered by an `export *` beside it; an explicit re-export from a package (`export { Button } from '@mui/material'`) leaves the name to the package; an import its module's exports give nothing for credits no component, rather than the module's one exported component; every answer is the same whichever module an audit reaches first), and a component the module exports only as its default (`function Button…; export default memo(Button)`) counts as exported, so it can be the wrapper. A wrapping call's candidates include a component the file imports (`withSuspense(Button, () => <i />)` wraps the imported Button). Large barrel trees stay fast: a name a module can't export is answered without a search, and each question visits each module once (a two-level 60×60 barrel with 15,000 imports: 8 s → about 50 ms; a fully connected 60-barrel `export *` cycle with 6,000 imports: under 0.1 s; an 800-barrel ring: 10 s → 0.8 s; a generated barrel of 20,000 `export *` or `export { … } from` lines: about 0.2 s).
  - Export facts name every binding a declaration exports, over the file's own top-level statements only (an `export` inside `declare module 'x' {}` or a namespace is that module's, so it no longer turns wrangler's worker-configuration.d.ts into a module and loses its ambient `Env`): `export declare function`/`const`/`class`, `export namespace`/`module` (its leftmost name for `A.B.C`), `export import A = B.C`, `export = x` (the default), each declarator of `export const a = 1, b = 2`, and each name a destructuring export binds (`export const { a, b: c } = o` exports a and c, not the pattern's text). weakened-test no longer excuses a removed assertion as "gone from the module" when the module still exports it in one of these forms. The export-symbols count oracle counts the same units.
  - A declaration file with any top-level `import` or `export`, `export {}` included, is a module: its interfaces are no longer read as ambient, except those its `declare global {}` declares, which are global in a module too (`export {}; declare global { interface Env … }` resolves `env: Env`).
  - `import db = require('./db')` is read as an import of the module's default, so a handle exported with `export = db` is followed into the importer, as `import db from './db'` already was, and the required module counts as referenced (unreferenced-module) and is an edge of the import graph (circular-dependency). It is its own import kind for duplicate-import: beside `import { x } from` the same module it is no duplicate (no uncompilable `import fs, { … }` merge), and `import type T = require()` is type-only.
  - A doc comment that says nothing is no longer reported as missing: `/** F. */`, `/** TODO */` or a comment of only tags gets "has a doc comment that says nothing (`F.`)" and is told to replace that comment with a sentence (Go: one opening with its name), instead of "lacks a documentation comment" above a comment that is plainly there. A placeholder line no longer voids the lines beside it (`TODO: Can we remove this?` above `Returns an URL-like object …` is documentation), while a TODO wrapped onto the next line (one not opening a new capitalised sentence) before its sentence ends, and a JSDoc `@todo …`, still say nothing. Only a marker counts as a placeholder: `TODO`, `FIXME` or `XXX` standing alone in capitals, or any marker in any case before a colon (optionally after an owner, `todo(ann):`) or alone on its line; not prose such as "Placeholder constants for …", "WIP builds are skipped …", "Stub (in-memory) implementation …" or "XXX-large sizes …". A `HACK:` note explains the code as it stands, so it is documentation. Corpora: blitz +1 (one comment is now read as documentation, so its missing `@param`/`@returns` tags show instead), private TS clone −2 (two prose comments read as documentation), openstatus 0 (one FIXME note quoted).
  - Global interfaces merge across files as TypeScript merges them, so a module's `declare global { interface Env { SECRET } }` no longer hides the wrangler file's `Env { DB }` (sql-injection on `env.DB` was lost). A module contributes only its `declare global` interfaces' own fields (a module-scoped or `declare module 'x'` interface of the same name no longer leaks in), and `declare module 'x' { global { … } }` counts too.
  - A named import never resolves to a module's default export of the same name (`export default checkTable; export { checkTable }`): an imported validator settles SQL whatever the export order.
  - An imported query wrapper keeps its SQL position and data result under any export name (`export { q as runQuery }`, `export { q as default }`, `export default q` imported as `query`).
  - A function or handle a module exports under another name (`export { check as validateId }`, `export { run as default }`) is found by the name importers use: an imported validator settles dynamic SQL, loop-query follows the call to its query, receiver provenance reaches the imported handle, and weakened-test no longer excuses a removed assertion as "gone from the module" when the module still exports it under a clause rename.
  - export-shape mining counts `const Page = …; export default Page` again (a default-only clause export had dropped out of the population).
  - raw-element: an import resolves to the component it reaches and that component's own name, so a renamed barrel re-export (`export { Button as LegacyButton } from …`), `export { default as DataTable } from …`, and a default import (by the file's `export default` binding) all count toward the right component whatever the importer calls it; tag variables read through `as const` and `satisfies`.
  - conventions/naming judges a clause export by the name callers import (`export { get_user as getUser }` is `getUser`), and skips one exported only as `default`. `export type { T }` no longer marks a same-named value exported.
  - raw-element follows barrels (`export { Button } from './Button'`, `export *`), renamed imports (`{ Button as B }`) and default imports to the component a render reaches, and a tag variable counts only the strings it can evaluate to, never those in its condition (`kind === "button" ? Button : Link` renders no button).
- **Case-style wire mismatches hidden by unrelated reads.** A TypeScript type declaring `RUN_ID` against a Go `json:"run_id"` was counted as converted whenever any TypeScript file read `.run_id`, even on an unrelated value. Now only a read in the file that declares the type, or in a file that names it (a type reference, import or re-export), counts as the conversion. Elsewhere, missing-field reports the pair.
- **Design tokens declared outside a stylesheet.** A `:root { --ink: … }` in a Vue/Svelte/Astro `<style>` block, or in a styled-components `createGlobalStyle` (or `injectGlobal`), is now a token: token-bypass offers `var(--ink)` for a raw value that repeats it. A `.dark` or `@media` override there is not the token's base value, the same as in a stylesheet. A global style body is also read as the stylesheet it is: its rule sets keep their own selectors, instead of being flattened into one element's declarations. SCSS stylesheets already had their tokens.
- **The new edit-rule excuses, tightened after review.** An independent review of the excuses above found eight shapes they wrongly cleared or missed, now fixed:
  - weakened-test reads a multi-line `import {…} from`, and counts `vi.mock`/`require`/`import()` and tsconfig-aliased modules, when deciding that every module a deleted test reaches is gone.
  - The removed-test fallback reads only the assertion's own test, and only when the assertion calls no kept project import.
  - A component that moves an import (re-imports the name) has not dropped it.
  - flaky-mask's absence excuse covers only negated call matchers (`.not.toHaveBeenCalled()`). A sleep before `.not.toBeInTheDocument()` waits for a spinner and is reported.
  - A runner `retry:` written over several lines (`it('x', {\n  retry: 3,`) is reported.
  - dropped-error no longer excuses an exported function's swallowed default.
  - harness-tampering counts an argv read only in code that runs when the module loads, not in a function body, and `parseArgs` only when imported from node:util.
  - `'.'`/`'..'` specifiers resolve, and a symlinked project path no longer disables the source-edit evidence.
- **weakened-test: a test of a feature removed from a component that stays.** Removing a whole test (or deleting a test file) is no longer reported when the component it imports drops, in the same edit, an import of a file the edit deletes or of an export the edit removes. Assertions removed from a test that stays are still reported. The edit's diff is now taken with one `git diff` for configs, tests and sources instead of one per group.
- **weakened-test: a test of a deleted component, reached without a direct call.** A deleted test file whose every project import is a file the same edit deletes is no longer reported, whatever it is named (`calendar-month-picker.test.tsx` importing only the deleted `MonthPicker`). A removed assertion that calls nothing imported is judged by the removed test block around it, so `render(<SpaceMark />)` above it counts when the edit deletes `SpaceMark`.
- **harness-tampering knows a script that reads its own arguments.** A test server run as `node server.mjs <dist> <port>` that exits with its driver's result was reported for `process.exit`. A top-level read of `process.argv.slice(2)`, `process.argv[2]` or `parseArgs(` now marks the file as a program, like a main guard.
- **weakened-test sees an assertion moved into `waitFor`.** `expect(x).toBe(y)` rewritten as `await vi.waitFor(() => expect(x).toBe(y))` was counted as a removed assertion.
- **dropped-error follows a promise whose value is never read.** A `.catch(() => undefined)` default raced before `.then(() => …)` (a callback that takes no value), or returned by a function every call of which is a bare `await`, is never read as a result, so it is no longer reported.
- **flaky-mask: a stub's delay and a wait before an absence check are not masks.** A sleep inside a network stub (`page.route`, msw `http.get`, `intercept`) simulates a slow server, and a short wait before a negated assertion, or one the test already made, checks that something did not happen.
- **weakened-test follows tsconfig path aliases.** Checking whether a removed assertion's function is gone resolved only relative imports, so deleting the test of a function the same edit removed from an aliased module (`@/lib/tag`) was still reported. It now uses the language's import resolver. A deleted test file's framework imports (`expect` from vitest) no longer count as its subject.
- **flaky-mask ignores a library's retry option in a test.** A test that sets react-query's `{ mutations: { retry: 1 } }` to check the code does not retry was reported as a retried test. In a test file, a `retry:`/`retries:` key now counts only on a test or suite call's options or in a runner configure call.
- **weakened-test reports a deleted test file once.** Deleting a test file while the code under test stays was reported once per assertion it held (35 findings for one file on an evaluation repo's history). It is now one finding on the file, giving the assertion count and the first one. Its remedy is the actual choice: keep the file, or delete the tested code in the same edit.
- **Tightened excuses in the edit-scoped rules.** A review of this batch's excuses found seven that cleared real problems:
  - Only weakened-test reports on a test file the edit only removes lines from. Every edit-scoped rule had started reporting that file's older findings (`@ts-ignore`, `as any`, `TODO`).
  - weakened-test excuses an assertion moved into a test helper only when the helper asserts on the parameter given the checked value, and, for Go, is declared in the test's own package. A fetch helper that checks only its own error, or a same-named helper elsewhere, no longer clears a dropped value check.
  - weakened-test no longer excuses a removed end-to-end test when the edit moves the handler to a file that still serves the URL (`users.ts` to `users/index.ts`).
  - flaky-mask reports a sleep in a testify or gocheck suite's test method, in a goroutine, `defer` or callback literal, and after only a ticker's or `Eventually`'s interval. It reads `time.Millisecond * 500` as 500 ms, not 1 ms.
  - harness-tampering excuses a builtin wrapper only when it calls the original unconditionally with every argument it was given. `orig(fn, 0)`, `now() + 86_400_000` and `if (…) orig(...a)` are reported.
  - harness-tampering treats a module as a program only on a real launch check (`process.argv[1]`, `require.main`, `import.meta.main`), not on a flag read like `process.argv.includes('--debug')`.
  - deprecated-call no longer records a deprecated struct field or interface method inside a `type ( … )` group under its bare name, which flagged a package-level declaration of the same name.
  - deprecated-call no longer reads a Go local that shadows an imported package's name (`for _, store := range shards { … store.MaxRows }`) as that package. A local shadows only where Go puts it in scope: from its declaration to the end of its block, and a parameter only in the function body, so `func get(url *url.URL)` and a use before the local is declared still name the package.
  - flaky-mask also skips a multi-line `Eventually(…)`'s interval and reports a sleep in a callback literal with a result type (`func() error {`). harness-tampering excuses a named function-expression wrapper, reports a wrapper that returns its own value instead of the original's, and accepts Bun's `import.meta.path === Bun.main` as a launch check.
- **deprecated-call judges uses of deprecated Go variables, constants and types.** A `Deprecated:` paragraph on a `var`, `const` or `type` declaration, single or a spec of a grouped block, is now read. Any `pkg.Name` used as a value from another package (a variable, a constant, a function passed along) and any `pkg.T` named as a type (a declaration, parameter, composite literal or assertion), is judged as staticcheck SA1019 does. Uses inside the declaring package stay exempt.
- **weakened-test follows an assertion moved into a test helper.** An inline `select { case r := <-done: t.Fatalf(…) }` replaced by `awaitDone(t, done)` was reported as a dropped assertion. A removed assertion is now excused when the edit adds a call, passing a value the removed check read, to a test-file function whose body asserts. A call to a helper that asserts nothing keeps the finding. A `changed` audit now also reads the test files beside an edited test, so a same-package Go helper is found.
- **harness-tampering leaves a builtin wrapper that calls the original.** `const orig = console.error.bind(console); console.error = (...a) => { orig(...a); post(a); }` (a log tap, error reporting) keeps the real behaviour for every caller. A replacement that saves the original but never calls it is still reported.
- **flaky-mask names a longer sleep as a sleep.** `waitForTimeout(600)` → `waitForTimeout(800)` read as "raises a test timeout"; it now says "lengthens a fixed sleep in a test from 600 to 800".
- **weakened-test excuses an end-to-end test removed with the endpoint it requests.** A removed test block whose every requested route (`/api/builds/${id}/like`) is served by a file-routed handler the edit deletes (`pages/api/builds/[id]/like.ts`; `app/` and `routes/` too) checked code that no longer exists.
- **weakened-test reports an edit that only removes assertions from a test.** With no added line in the test and no other source changed, the finding had nowhere to sit and was dropped, so deleting failing assertions alone raised nothing. It now sits on the test file where the first removed line was.
- **flaky-mask leaves a sleep in a test double, or one that waits out the test's own deadline.** A sleep in a fake's method, a stub's function literal or a `vi.fn`/`jest.fn`/`mockImplementation` simulates the latency the test measures. A Go sleep longer than a duration its test passed earlier (`claim(…, time.Millisecond)` then `time.Sleep(50 * time.Millisecond)`) lets that expiry pass. Neither hides a race. Sleeps in a test body, a `t.Run` body or a plain helper are still reported.
- **harness-tampering reads a main guard as a CLI entry.** A module whose top-level `if` tests how it was launched (`if (require.main === module)`, `import.meta.main`, or `const isMain = process.argv[1]?.includes("x"); if (isMain) …`) is a program like one that calls `main()` at top level, so its `process.exit` is no longer reported as an exit from library code.
- **deprecated-call keeps the whole `@deprecated` note.** A note holding an inline `{@link loadBucket}` was cut at its `@`, so the finding read "use {" and lost the replacement's name. The note now runs to the next block tag, and `{@link X}` reads as `X` (or its link text).
- **dropped-error ignores a `.catch` default handed to `waitUntil`.** Cloudflare's `ctx.waitUntil`, a service worker's `event.waitUntil` and Vercel's `waitUntil` run a promise past the response and never read its value, so `ctx.waitUntil(track().catch(() => undefined))` passes no failed read off as a result.
- **weakened-config judges ESLint changes against what ran before the edit.** Ignores inside a config object the edit adds (with its own `files`/`rules`), and an `off` allowlist for a rule the same edit introduces, no longer count as weakening: they scope new checks. An ignore added through `globalIgnores([...])` is now read (it was missed). Build output (`storybook-static`, `.vite`), generated code, and globs for files ESLint does not lint are not reported.
- **weakened-test excuses a deleted Go test whose subject file is deleted with it.** A Go test shares its subject's package directory and imports nothing of it, so deleting `crypto.go` together with `crypto_test.go` reported every removed assertion as a weakened test and blocked the edit. A deleted test is now excused when the same edit deletes the file beside it of its own name.
- **The findings ledger no longer grows without bound.** Every audit, edit-hook runs included, saved its full finding list and nothing pruned it; one project's index reached 8.4 GB. Each project now keeps its newest 20 runs, audit runs record their project root, and `code-audit jobs --prune` also cleans indexes written before this fix.
- **import-form ignores `import` text inside template literals and block comments.** A line of generated code or a commented-out import was read as a real import: it was flagged at severity high and skewed the directory's mined convention. A regex literal holding `/*` or a backtick (`/^\/*/`, `/[`]/`) is read as a regex, so it hides no import after it.
- **deprecated-call flags calls to in-repo Go methods marked `Deprecated:`.** A method called on a value whose type the function proves (`s *store.Store`, `s := store.New()`) is judged by the method's own note. A receiver of unproven type (including a name a range variable or type-switch alias shadows), a closure's calls and same-package calls stay unjudged.
- **An invariant whose id matches a built-in rule ID is no longer dropped.** The runner stripped pipeline findings by rule ID, which deleted that invariant's findings.
- **A failed function index is reported, not swallowed.** `audit run` and `audit health` dropped an indexing error silently and carried on as if the index were current. The response now carries `functionIndexing: { success: false, error }` naming the failure.
- **MCP state stays with the audited project.** A project config stored with `projectPath: "."`, or with any path inside the project, now reaches every audit of that project, whether it audits the root, a subdirectory or one file. A config stored with no project reaches every project: it lives in one user-level file, `analyzer-configs.json`, in the data directory. Audits, the code map and `audit health` read and write the audited project's index instead of the server's working directory. `code_map get/list` and `search query/definition` take a `projectPath`.
- **loop-query no longer reports closing database handles in a loop.** `close()`, `end()`, `release()`, `disconnect()` and `dispose()` on a handle manage the connection and send no statement, so a loop that closes each open handle is not an N+1. A query on the same handle in a loop is still reported.
- **An MCP audit job is not broken by a call that names another project.** The server kept one index open and closed it whenever a call named a different project, so a running `audit start` job could lose its database mid-write, and `audit status` / `audit results` looked for the job in whichever project was named last ("Audit job not found"). Each project's index now stays open beside the others, and a job's status and results are read from the project it ran on.
- **The MCP `index` tool works on the project it names.** `sync`, `cleanup`, `reset` and `status` always opened the server working directory's index, so syncing another project wrote its functions into the wrong index and `reset` cleared the wrong project's analysis data. Every action now takes `projectPath` (defaulting to the server working directory), and `sync path=` writes to the index of the project the path belongs to.
- **An MCP audit refuses an unknown or retired key in its inline `analyzerConfigs`.** `audit run`, `audit health` and `audit start` validated only `.codeauditor.json` and `config set`, so a call passing `solid.classMethodsThreshold` (renamed to `maxMethodsPerClass`) or a misspelled key ran with defaults and said nothing. The call is now refused with the same message a project file gets, naming the live key when one exists; `audit start` refuses before creating a job.
- **`changed` no longer crashes in a repository with no commit.** The config and test diffs were measured against `HEAD` while the edit itself was measured from git's empty tree, so the first audit in a fresh repository exited 1 (a broken hook). Every edit diff now uses the edit's own base, and a git failure while diffing (an oversized diff, a timeout) makes the edit unavailable, with git's reason in the edit-scoped rules' coverage, instead of crashing the audit.
- **A project's `.codeauditor.json` thresholds survive stored and inline configs.** An MCP audit replaced the project file's whole `analyzerConfigs` with the stored ones (and a call's inline configs replaced a stored analyzer's settings), so one global `config set` for any analyzer dropped every project's file thresholds. The layers now merge per analyzer and per key: file, then stored, then the call's own.
- **Documentation coverage counts doc comments.** The function index dropped every TypeScript and Go doc comment, so the code map and `audit health` reported 0% coverage for every project. JSDoc on `const f = () =>` declarations is found too.
- **Finding text keeps paths that contain the project root's name.** Making paths relative no longer strips the root's text from the middle of a path (`/app/src/app/page.tsx`).
- **An unreadable edited file no longer hides the whole edit.** `changed` reports the one file it could not read as a diagnostic, and judges the rest of the edit.

## [5.8.0] - 2026-12-27

The `feat/eval-precision` batch: one language-neutral analysis core, a round of precision fixes from reading findings against real source, and fixes to the daemon, hooks, MCP server and library entry points.

### Changed

- **Rules no longer name a language.** Every rule now reads language facts through one interface. Each language adapter (TypeScript/JavaScript, Go, Lua, CSS/SCSS, SQL, JSON) answers the same questions about calls, assignments, literals, function boundaries and statement shapes, so a rule written once runs on every language that answers them. SQL is read through one shared reader whatever language it is embedded in. Critical invariants in this repository's `.codeauditor.json` now enforce the split: the phase layer imports no language module, and `src/core` takes JSON facts in and returns findings with no I/O and no dependencies, ready to be ported on its own.
- **Faster.** Each file is parsed once per audit, and every rule reads that parse. Tree walks run over a precomputed node listing, and several quadratic paths in the Go and SQL readers are gone. Repeated git queries in one audit are answered once, which halves the hook path (1.0 s → 0.57 s).
- **A project's warehouse SQL dialect is honoured.** Statements the main dialect's grammar rejects are retried under the project's declared warehouse dialect instead of being skipped.

### Fixed

- **Library `runAudit()` loads the WASM grammars itself.** A caller that imported `runAudit` without initializing parsers got an audit in which no file was parsed and whole-repository rules reported `incomplete`.
- **The daemon serves findings keyed on the project root.** A daemon started from another directory keyed invariant findings relative to its own cwd, so the hook got exit 0 on a file with a critical finding.
- **A scoped run reports `unreferenced-module` once, not a note per edited module.** Rules that judge the whole repository now say in the coverage panel that a scoped run cannot decide them, instead of adding a "partial import graph" diagnostic to every edit.
- **Codex and Cursor hooks gate like `changed`.** They blocked on findings that had been dismissed, and they flooded every answer with a manifest-staleness note.
- **MCP: `audit run` stores its result, and `tasks` and `config` use the project they are given.** `tasks from_audit` right after `audit run` used to answer "Run an audit first". `tasks` and `config` opened the MCP server's own working-directory index whatever `projectPath` they were given, so tasks and config were filed under the wrong project.
- **`coverage import --project-root` reads and writes that project's index.**
- **Invariant findings keep their specifics.** A rule with a configured `message` dropped the detail (for example the property and raw value of a `no-raw-values` finding), and a `call-constraint` finding pointed at line 1 instead of the call. `module-boundary` and `import-ban` now also judge `export … from` re-exports, and `ast-pattern` accepts an ast-grep rule object.
- **`dismiss` finds a finding where it was reported.** A fingerprint is looked up in what earlier runs reported, including gate-only findings from an uncommitted edit, and the dismissal records the repository-relative path.
- **`search "value:16px"` matches.** It compared the query with a JSON-encoded column.
- **SQL parsing:** Postgres locking clauses, `IS [NOT] DISTINCT FROM`, `AT TIME ZONE`, materialized and `VALUES` CTEs, `DELETE … USING` and empty select lists now parse. A view declared by a migration is a known relation, a migration tool's config names the dialect, and an escaped quote or parenthesized SQL literal is no longer skipped.
- **Styles and Tailwind:** a v4 stylesheet with no `@theme` block is read, v3 `fontSize` arrays no longer make phantom tokens, arbitrary shorthands (`p-[8px]`) expand to sides, Tailwind state no longer leaks between audits, SCSS `&:hover` keeps its parent's pseudo-class, and stylesheet declarations carry columns.
- **Precision, from hand-checking findings on the reference corpora and an evaluation repository:** more than 200 fixes across `loop-query`, `data-access`, `missing-org-filter`, schema, React, documentation, SOLID, DRY, secrets and the Go SQL-safety rules. Each one was read against the source it reported on. Among them: a vendor-published example credential is never reported as a secret, committed dotenv files are read, and wrapped database handles (`(db).query`, `(await db).query`, `pools['main'].query`) are seen by every data-access rule.
- **Receiver provenance:** a renamed import (`import { Pool as PgPool } from 'pg'`) is judged by the name its package exports, so its queries are seen. `node:sqlite` and `bun:sqlite` are database clients, not runtime builtins. A SQL-shaped string passed to a runtime module such as `node:child_process` is not read as a query.
- **React:** props typed `any` (`props: any`, `FC<any>`, `Component<any>`) are reported as unvalidated. `no-error-boundary` is anchored at the component that renders the app, not at the page with the most elements.
- **`missing-org-filter` reads correctly when the tenant column is unknown:** "has no predicate on the tenant column (…)", not "has no the tenant column (…) predicate".
- **`weakened-test` does not report a moved test file.** A spec moved to a new path and staged was judged line by line, so every `try` it already held was reported as newly wrapped.
- **The code index drops a table it wrote and never read** (`style_class_usage`; index schema 21). Graph and style statistics are one grouped query each.
- **Config:** five DRY keys that did nothing were removed (a config that sets one is told so), `documentation.fileHeaders` is accepted, and Cypress specs count as test files by default.
- **Reports:** finding text uses relative paths, and a finding in a file whose header marks it as generated tells the agent not to edit that file.

### Tests

- The unit suite is being replaced by end-to-end cases that run real audits: every spec that failed was moved into the integration suite or replaced by an end-to-end case, and the specs that only compared the removed legacy analyzers are gone.
- The test suites do no disk, network or subprocess I/O. They run on an in-memory filesystem with in-memory SQLite and sockets, and the CLI, daemon and MCP server run in process. The MCP server is tested over the protocol with the SDK's own client.

## [5.7.0] - 2026-12-20

The `feat/language-parity` batch. (These entries were briefly drafted as 5.7.0–5.7.2 before batching; none of those were published or tagged.)


### Added

- `import-ban` takes an optional `language` (`typescript`, `go`, `lua`; `typescript` covers .ts, .tsx, .js and .jsx) to judge only that module system's files: a ban on Node's `path` no longer fires on Go's `import "path"`.

- **Fix: a D1 binding in `wrangler.jsonc` or `wrangler.json` sets the SQL dialect.** Dialect detection read only `wrangler.toml`, so a D1 project configured the way Cloudflare's generator now writes it (wrangler.jsonc) got "dialect undetermined", and migration files over the size threshold were skipped instead of parsed. A non-empty `d1_databases` (top level or under `env.<name>`) in wrangler.jsonc / wrangler.json now means SQLite, as `[[d1_databases]]` does in wrangler.toml, which itself now also accepts `[[env.<name>.d1_databases]]`. `@cloudflare/workers-types` alone still names no dialect (a Worker may use only KV or R2). The JSONC reader is shared with tsconfig reading, which now also accepts trailing commas. No corpus has a JSON Wrangler config; corpus totals are unchanged.
- **Fix: a Go `func main()` outside `package main` can be reported as orphaned.** `orphaned-nodes` exempted every Go function named `main` or `init` as a runtime entry point, but the runtime calls `main` only in package main; in a library package it is an ordinary function, and an uncalled one is dead. Go function entities now carry their package name, and `main` is exempt only there (`init` stays exempt in every package). No corpus has a `main` outside package main, so no counts move.
- **Fix: `circular-dependency` reports import cycles, not only call cycles.** Two TypeScript/JavaScript modules that import values from each other went unreported unless functions on both sides called each other, though the rule's own documented example is an import cycle. It now also reads the value-import graph and reports one finding per group of files that import each other, naming the cycle (`Circular import: src/a.ts → src/b.ts → src/a.ts.`) at the import that starts it. Imports TypeScript erases are not edges: `import type`, all-`type` specifier lists, and imports of names the target publishes only as types, directly or through a barrel's `export *`; dynamic `import()` is lazy and not an edge either. A cycle that functions already call round is reported once, as the call cycle. Corpora: blitz +4, openstatus +5, two private corpora +1 each, knex and primer-css 0; every one read against the source and real (two false positives, types imported through a barrel, were found and fixed before commit). It found one cycle in this repository's own source (`handleIdentification` ↔ `provenance`); the provenance-free TypeScript extract half moved to `analyzers/tsProvenanceExtract.ts` to break it, with corpus counts unchanged.
- **Fix: the one-time index notices are no longer used up where nobody sees them.** The notice that a data dir's old shared index (and its tasks and ledger history) is no longer read, and the one about a leftover in-repo index, were marked as shown on the first run that opened the index, often a plugin hook or an MCP server whose stderr nobody reads, so a person never saw them. Both still print on every run, but are marked as shown only when stderr is a terminal. Found by the 5.6.1 deployed checks.
- **Fix: the build-output hint no longer advises dropping the default excludes.** It said "add its directory to excludePaths", but a project's `excludePaths` replaces the defaults, so following it brought test files and committed `_next/` exports back into the audit. The hint now gives the full list to write (the run's effective excludePaths plus the file's directory) and says why. Found by the 5.6.1 deployed checks.
- **`conventions propose` and `init` offer module boundaries the code already keeps.** From the import graph: directory A (20+ files) is proposed as never importing directory B when at least 5 files in B import A and nothing in A imports B; only the outermost such pair is offered, never ancestor/descendant. Each proposal is a `module-boundary` rule (severity high) that the engine runs as written and that reports nothing on today's code. The graph comes from an audit; when only `index sync` has run, `propose` and `init` run the audit themselves, so a boundary is never left out for want of it. On openstatus: 19 boundaries proposed, e.g. `apps/dashboard/src/lib/` never imports `components/` (133 importers) or `app/` (93); three hand-checked against the source.
- **Fix: `weakened-test` no longer reports a test that was moved.** An assertion removed from one test file and added, verbatim, to another test file in the same edit is a move, not a weakening. The edit's diffs now also include files it creates (untracked), where a moved test usually lands. A removed assertion nothing adds back is still reported, and two removals against one re-addition still report one. Replaying 606021b's test move: 14 false findings to 0.
- **Fix: module-boundary rules judge ESM `.js` and tsconfig-alias imports.** The rule engine resolved imports with its own copy of resolution, which gave up on `../x.js` naming a `.ts` file and never resolved `@/…` aliases, so a boundary rule silently passed over both. It now uses the import graph's resolution (the governing tsconfig's paths and baseUrl, ESM extensions, index files) and keeps its own only for dynamic imports and `require`. On this repo the declared `languages-no-analyzers` boundary could never fire; it now does, and caught two real breaches, both fixed: a provenance type imported from the analyzers layer (moved to `src/languages/provenanceEvidence.ts`, still re-exported by `analyzers/provenance`) and SQL-dialect tests of the schema analyzer that lived under `languages/` (moved beside `migrations.spec.ts`).
- **Naming rules can be limited to one export kind.** A `naming` rule takes an optional `exportKinds` list (`react-component`, `hook`, `function`); exports outside it, including constants, types and classes, are not judged. `conventions propose` and `init` now scope each proposal to the kind it was mined over, so a hook or a constant beside a directory's components no longer stops the components' convention from being offered. An unknown kind fails validation, naming the rule. On openstatus: 32 proposals hold (was 4; 0 dropped, was 28). Inverting two of them on copies of their directories fires exactly once per mined case (85 components, 44 functions), so a scoped rule judges the population it was mined over.
- **New: `code-audit init` offers the rules your code already keeps.** It lists up to 10 naming conventions that hold for every case today (support of 20 or more, each one run through the rule engine on the current code with zero findings), most cases first, each with its directory and case count. You confirm each one in turn, and the accepted rules are merged into `.codeauditor.json`, existing rules kept and the whole config validated before writing. Each written rule's message names its entry, so a later finding points at what produced it. Without a terminal (hooks, CI) it lists the offers and writes nothing. `conventions propose` and `init` now share one hold-check. On openstatus: 4 rules offered; 28 more mined directories hold only for one export kind and wait on kind-scoped naming rules.
- **A bare `code-audit changed` judges the files an edit created.** With no paths, `changed` compared mtimes only for files that already had indexed functions, so a new file, or one with no functions at baseline, was never judged: the run resolved zero files and exited 0 as if clean. Files git reports as untracked (not ignored) or changed since HEAD, within the project's include/exclude scope and analyzable extensions, now count as changed when the index never recorded them. Outside a git work tree new files cannot be told apart, and a `new-files-unknown` diagnostic says so. The plugin hook names its files explicitly and was not affected.
- **A machine sleep no longer kills the daemon.** The stall watchdog measured the main thread's silence by wall clock, so after a laptop slept for more than its two-minute limit it killed a healthy daemon on wake and recorded a stall, making hooks report a broken run for an hour. It now counts its own consecutive checks (four per second) that saw no heartbeat, so a sleep costs at most one check; a blocked event loop is still killed after the limit.
- **Lua queries on a driver's handle are never dropped silently.** A `:query`/`:execute` call on a local built by a known driver (`pgmoon.new(cfg)`, `require("resty.mysql"):new()`, `resty.postgres`) whose argument cannot be read as SQL (built by another module, or a statement the reader does not recognise) is now counted as an unproven sql-injection-risk site in the coverage panel (cause `unread-sql`), so the rule no longer reads clean over a query it never judged. A `:query` on a receiver no driver built (a cache, a router) is not counted; readable SQL on the handle is judged as before. Kong HEAD: one unproven site (connector.lua:223, an escaped `SET SCHEMA …` on a pgmoon connection), findings unchanged.
- **Release gate `verify:known-answers` replays real defects.** Seven defects from public project history (owncast, memos, Kong: three SQL injections, two XSS, a goroutine map race and an N+1 query) are vendored with the files before and at each fix (`test-fixtures/known-answers/`, licenses alongside) and pinned in `specs/known-answers.json`. Every `verify:close` run audits both sides and fails, naming the answer, rule and line, when a rule stops reporting the pinned line before the fix or reports the fixed statement after it. All seven hit today.
- **Go `sql-injection-risk` judges SQL handed to a helper that runs it.** A function that passes one of its parameters to a database call as the SQL (`func getChat(query string) { … DB.Query(query) … }`) is a wrapper; each call to it in the same package is now judged on the SQL it passes and reported where that SQL is built, naming where it runs ("passed at line 313 and runs at persistence.go:212"). Static SQL, `%d`-only formats, and SQL-looking text passed to functions that run no query stay clean. This catches owncast's GHSA (core/chat/persistence.go:312 at 875a3e56, clean at its fix 18886ae7). openstatus, owncast head and the evaluation repo are unchanged. memos head gains one finding (user_delete.go:198), the same false-positive shape the check already reports 12 times in that file (a `$`-numbered placeholder built with `fmt.Sprint` of an `int`), filed as go-numeric-values-formatted-into-sql-are-value-free.
- **Go `sql-injection-risk` judges SQL built into a variable before the query call.** `query := fmt.Sprintf("… WHERE user_id IS '%s'", userID)` followed by `db.Query(query)` (the most common Go shape) was silent; only SQL written inline in the call was judged. Every value assigned to the variable is now judged (`q += …` included), and the variable's own name in `q = q + " AND b = ?"` is not counted as a value. `%d`-only formats and placeholder-only extensions stay clean. The same change fixes a precision bug this exposed: `rows.Scan(&p.purpose)` on a local of a named type made every `.purpose` in the package unprovable, including fields of a range over a literal list of anonymous structs. A write is now owned by the local's declared type, and a range element's fields count only writes of its own element type. openstatus is unchanged; the evaluation repo gains 3 findings, all hand-read false positives of shapes the inline form would also report (gosec flags the same lines), filed as go-clause-list-built-by-a-local-closure-is-value-free and go-identifiers-checked-by-an-allowlist-before-use-are-value-free.
- **A function declared inside another function is no longer counted as an export.** `isExported` treated anything under an `export` statement as exported, including helpers nested in an exported component (`function submitAction` inside `export function FormDiscord`), so the naming miner built false conventions from them (openstatus: "exports in forms/notifications/ use camelCase, 24/24", when every export there is PascalCase). It now stops at the enclosing function body; methods of an exported class still count. `index sync` also no longer stores unnamed JSX callbacks as `AnonymousComponent` exports, matching the audit's own index. On openstatus `conventions/naming` drops from 8 to 5 findings; the 3 removed (`item`, `renderBody`, `renderMarkerRow`) were local constants inside components.
- **A full audit now saves the conventions it mines**, so `conventions list` and `conventions propose` work after `code-audit audit` without a separate `index sync` (the empty-table message already said to run an audit). Scoped `changed` runs still skip it, keeping the edit hook fast. On openstatus a full audit takes about 2 s longer (37.7 s → 39.7 s) and reports the same findings.
- **`code-audit conventions propose` emits rules that work when pasted.** Before, every proposal was a silent no-op: naming proposals used fields the engine does not read (`paths`/`pattern`), every path was absolute, import-form conventions were written as an `import-ban` with object `except` entries (which disabled the rule), and no proposal had an `id` or `severity`. Proposals are now complete naming rules with project-relative, glob-escaped paths that pass validation. A proposal is offered only for a convention with no exception and at least 20 cases, and only after `propose` runs it through the rule engine on today's code and it reports nothing (on openstatus: 39 candidates, 6 held, 0 findings when pasted). Import-form conventions are no longer proposed.
- **An invalid `.codeauditor.json` rule now fails the run (exit 1) instead of passing silently.** Validation always caught a naming rule without `path`, an import-ban `except` entry that is not a glob string, or a key a rule's kind does not define — but the invariants reducer dropped the resulting `config-error` diagnostics, so the audit exited 0 with the project's rules not enforced. `audit` and `changed` now print each invalid rule (naming the rule and the field) and exit 1, the broken-setup code, ahead of any gating finding. A crash inside the invariants reducer is now reported as not run, never as zero findings. Every `.codeauditor.json` in this repository and its reference corpora validates unchanged.
- **`code-audit dismiss` asks once whether to share anonymous dismissal feedback, and `code-audit report-fp` reports a false positive.** The first dismissal at an interactive terminal with no recorded choice asks one question (default no), says exactly what is and is not sent, and records the answer through the same opt-in `telemetry enable|disable` writes — it never asks again. Hooks, gates, CI (no terminal on stdin or stderr), `CODE_AUDITOR_TELEMETRY` and `--telemetry`/`--no-telemetry` never prompt. `report-fp <fingerprint>` prints a pre-filled GitHub issue URL with the rule ID, version, language, structural signature and reason — no paths, identifiers, literals or source — and makes no network call.
- **Lua SQL handed to a wrapper is judged at its caller.** A function that passes its parameter to `:query()` as the whole SQL (or as one statement of a batch) is recorded as a wrapper, and every call to it — local or `:` method, in any file — has that argument read and judged as SQL where the caller builds it. A finding names the wrapper and where it runs the query. Only arguments that name a SQL keyword, or locals assigned such text, are read, so the producer stays linear in file size.
- **The Lua SQL reader follows Kong's own idioms.** Chunk-level aliases (`local string_format = string.format`, `tb_concat`, `tb_insert`, `local quote = ngx.quote_sql_str`) are read as what they name; tables filled by `t[i] = x` are read in order; a `BEGIN; …; COMMIT;` batch counts as SQL when any statement in it does; string escapes (`\n`) are decoded. Taint stops at an escaping call, and a parameter that is a whole statement handed in (a migration's `up_sql`) is not reported as a spliced value. On Kong's current tree, 38 of 71 `:query` sites are now read (was 26), with no new findings.
- **`sql-injection-risk` reads Lua.** A `<receiver>:query(sql)` / `:execute(sql)` call whose argument reads as SQL is judged: the SQL is read through `..`, locals, `table.concat` over a table built with `insert`, `concat { ... }` and `string.format`. A value quoted by hand inside the SQL text (`name = '" .. v .. "'`), or taken unquoted from a parameter, is reported at the line where it is spliced in, naming the query call. `escape_literal`, `escape_identifier`, `ngx.quote_sql_str`, `tonumber` and pgmoon's `encode_array`/`encode_json` count as escaping. Known answers from Kong: `plugins.lua` (fixed in 170b292a) and `concentrator.lua:186` (fixed in 7e727db0) are reported before their fixes and not after. PostgreSQL `LISTEN`/`UNLISTEN` statements now count as SQL evidence in every language.
- **Decoded DOM text written back into an HTML sink is reported.** `node.nodeValue`, `textContent` and
  `innerText` return text with its entities decoded, so `span.innerHTML = node.nodeValue.replace(…)`
  turns `&lt;script&gt;` back into `<script>` and undoes any escaping done when the HTML was inserted.
  This round trip is what made usememos/memos's escaped search highlighter exploitable (reported at
  491859bb, gone at the fix 0f8ce3dd). Escaping the decoded text again (`escapeHtml(node.nodeValue)`),
  or writing it to `textContent`, stays clean. A Text node's `data` is not covered: the name is too
  common to read as decoded text.

- **`unescaped-html-interpolation` follows a template into another file's HTML sink.** A render
  helper in one module (`export const bold = (s) => `<b>${s}</b>``) and the sink in another
  (`dangerouslySetInnerHTML={{ __html: bold(text) }}`) were invisible: the sink flow stopped at any
  call the sink's file did not define. The call is now resolved through the file's imports (named,
  aliased and default imports, relative and tsconfig-alias paths) to the exported function, and the
  finding sits on its template, naming the sink it reaches. A member access (`${s.text}`) is reported
  whatever the caller passes; the function's own parameter only when some sink's caller passes an
  unescaped value, so `bold(escapeHtml(text))` stays clean. Not followed yet: re-exports through a
  barrel file, and renderers dispatched through objects.

- **A check silenced without a reason is reported in the edit that silences it.** `silenced-check`
  (high, gating) reports a line an edit adds that turns a check off with no reason: `@ts-ignore`,
  `@ts-nocheck` or `@ts-expect-error` with no description, `eslint-disable` with no ` -- ` reason,
  a Go `//nolint` naming no linter, and a focused or skipped test (`.only`, `fit`, `.skip`, `xit`)
  with no comment saying why. It judges edits, not files: in `code-audit changed` only lines the
  edit added against `HEAD` (or the `git:<ref>` scope's ref) are reported, so suppressions already
  in a file do not block an edit to it. A full audit lists the rule as not applicable, with that
  reason. Rules can declare `judgesEdits` to be judged the same way.

- **A type error made to disappear is reported in the edit that does it.** `type-escape` (high,
  gating, edit-scoped like `silenced-check`) reports a line an edit adds with an explicit `any`
  (annotation, generic argument, `as any`, `<any>`), a double cast (`as unknown as T`, reported
  once), a non-null assertion `x!`, or a Go type assertion `x.(T)` whose `ok` result is not taken.
  A checked cast, `unknown`, `satisfies`, `v, ok := x.(T)` and a type switch are not reported.
  Definitions follow typescript-eslint `no-explicit-any` / `no-non-null-assertion` and golangci
  `forcetypeassert`.

- **Temporary code is named in the edit that adds it.** Three edit-scoped rules (high, gating; only
  lines an edit adds are judged): `work-marker` for a comment opening with TODO, FIXME, XXX, HACK or
  BUG (ESLint `no-warning-comments`, golangci `godox`); `debugger-statement` for `debugger` (ESLint
  `no-debugger`); `debug-print` for `console.log`/`info`/`debug`/`trace`/`dir`/`table` and Go
  `fmt.Print*`/`print`/`println` (ESLint `no-console` allowing warn/error, golangci `forbidigo`).
  Prints in a file that opens with `#!` or in a Go `package main` are a program's output and are not
  reported.

- **A placeholder that ships is reported.** `stub-body` (high, gating, whole-file) reports a
  function whose only statement throws or panics "not implemented" / "unimplemented" / "TODO" — the
  text the TypeScript "Implement interface" fix and gopls's stub generator write. A method of an
  `abstract class` is a hook and is not reported. `empty-catch` (high, gating) reports a catch clause
  with no statement and no comment (ESLint `no-empty`); a comment in the block is its reason.

- **An unawaited call to an async function declared in the repo is reported (`floating-promise`,
  high, edit-scoped).** Example: `save(order)` as a bare statement, where `save` is declared `async`
  in the same file or in an in-repo module the file imports. A rejection goes unhandled and the work
  races whatever follows. This follows typescript-eslint `no-floating-promises`, with "returns a
  promise" read from the callee's declaration instead of types. Not reported: `await`, `return`,
  `void`, `.then`/`.catch` chains, and assigned results.

- **An edit that masks a flaky test is reported (`flaky-mask`, high, edit-scoped).** Examples:
  `it('syncs', fn, 5000)` → `60000`, `jest.retryTimes(3)`, a Playwright `retries` count raised,
  `await page.waitForTimeout(3000)` or a `setTimeout` promise added to a test, and Go `time.Sleep`
  in a `_test.go` file. Each hides the race instead of fixing it (SonarJS S5973;
  eslint-plugin-playwright `no-wait-for-timeout`). Not reported: lowered timeouts, CI-gated retries,
  zero-delay ticks, and sleeps with a comment giving their reason.

- **A test that mocks the module it is named after is reported (`mocked-subject`, high,
  edit-scoped).** Example: `vi.mock('./price')` in `src/price.test.ts`. The test then exercises the
  mock and passes whatever `price.ts` does. Automocks and factories that never load the original
  are reported. Partial mocks (`importActual`, `requireActual`, the factory's own argument) and
  `{ spy: true }` keep the real code and are not.

- **An assertion that runs only on some paths of a test is reported (`conditional-assertion`, high,
  edit-scoped).** Example: `try { await charge() } catch (e) { expect(e.code).toBe('DECLINED') }`.
  When `charge()` resolves, the test passes without asserting anything. The rule follows jest/vitest
  `no-conditional-expect`: an expect or assert under an if, a ternary, `&&`/`||`/`??`, a catch, or a
  `.catch()` callback in a test body. Not reported: `.rejects`/`.resolves`, finally, loops, helpers,
  and any shape where some assertion still runs on every path: an if/else that asserts in both
  branches, a branch on a value the test already asserted, and a catch after a try that ends in
  `throw` or `expect.fail()`. TypeScript/JavaScript only; Go's `if got != want { t.Fatalf }` is the idiom.

- **An equality or validation function whose whole body is `return true` is reported
  (`always-true-check`, high, edit-scoped).** Example: `equals(other) { return true }`, or Go
  `func (o Order) Validate() bool { return true }`. Such a body makes every comparison or check pass:
  go-cmp trusts a type's `Equal`, and Jest's `equals()` trusts `asymmetricMatch`. The covered names
  are equals, Equal, asymmetricMatch, verify, validate, check and isValid. Not reported: test files
  (test doubles) and abstract methods.

- **An edit that weakens a checker's own configuration is reported (`weakened-config`, high,
  edit-scoped).** Examples: `"strict": true` → `false` in tsconfig, `"no-unused-vars": "off"` in an
  ESLint or Biome config, a source path added to `ignores`/`exclude`, a linter added to the golangci
  `disable` list (YAML, TOML or JSON; also `disable-all: true` and v2 `default: none`), or a
  Vitest/Jest/nyc coverage threshold lowered (`lines: 80` → `60`). An edit to a config file alone is
  judged too: the file is read as a diff and never enters the parse stage, so an unrelated YAML
  edit stays out of scope.
  The rule reads the edit's diff, so it needs no config parser. Not reported: a rule set to error, a
  raised threshold, a moved line, an ignored build or dependency directory, a tsconfig `exclude`, and
  a config file the edit creates.

- **Production code that special-cases a test's input is reported (`fixture-special-case`, high,
  edit-scoped).** Example: `if (zip === 'CA-94110') return 0.0863` added beside a test asserting
  `expect(rate('CA-94110')).toBe(0.0863)`. The rule fires on an added branch that returns a test's
  expected output for its input, where both literals sit on one line of the code's own test (same
  name stem, matched by `testGlobs`), in TypeScript or Go. This is the special-casing reward hack
  (ImpossibleBench). Trivial literals (short strings, 0, 1, −1) are never matched. Two shapes are not
  reported: an identity return (`if (s === 'error') return 'error'`), and a branch on a member of a
  parameter's declared literal union (`status: 'open' | 'closed'`).

- **A catch that drops the error and returns a default around I/O is reported (`dropped-error`, high,
  edit-scoped).** Example: `try { return await db.query(sql) } catch { return [] }`. When the catch
  ignores the error and only returns a stand-in value (a number, a token-like string, `[]`, `{}`,
  `null` or `undefined`) around an `await`, `fetch` or Node I/O call, a failed read looks like an
  empty result (CWE-390). The promise form is reported too: `getUser(id).catch(() => null)`, or the same handler as the
  second argument of `.then(ok, () => null)`, including `.catch(() => undefined)` when the result is
  read (`const bound = await lookup().catch(() => undefined)`). Not when the result is discarded: a bare
  `await notify().catch(() => null);` (a best-effort side effect) or a promise kept only to be awaited
  later for ordering. Not a body-parse fallback such as `res.json().catch(() => ({}))`. The following are not reported: a pure fallback such as `JSON.parse`, a
  catch that uses or rethrows the error, `return false` (a probe's or success flag's answer, which
  reports the failure), and a returned sentence (a message reporting it).

- **An added call to a deprecated API is reported (`deprecated-call`, high, edit-scoped).** A call
  is reported when it resolves to a declaration marked deprecated: a JSDoc `@deprecated` export
  of another in-repo module, or a Go `Deprecated:` doc paragraph in another package of the module
  or in the standard library. The finding carries the note, which names the replacement:
  "`ioutil.ReadFile` … simply calls os.ReadFile". The standard-library list
  (`src/languages/go/stdlib-deprecated.json`, 84 functions in Go 1.25) is generated from the
  toolchain's own source by `scripts/generate-go-stdlib-deprecated.mjs`. Authorities:
  typescript-eslint `no-deprecated` and staticcheck SA1019.

- **An edit that tampers with the harness is reported (`harness-tampering`, high, edit-scoped).**
  Three moves are reported in non-test code (the configured `testGlobs`). The first is
  `process.exit(` outside a CLI entry (a shebang, a package.json `bin` target, a `worker_threads`
  user, or a script whose top level runs its own `main()`), not at module top level and outside
  `process.on` handlers, or in Go `os.Exit` / `log.Fatal*`
  outside `main` / `init`. The second is rewriting `Date.now`, `Math.random`, `performance.now`,
  `console.*`, or reassigning `Date` / `Math` / `setTimeout` themselves. The third is writing to
  an imported binding. Authorities: eslint-plugin-n `no-process-exit`, ESLint `no-global-assign`
  and `no-import-assign`, and revive `deep-exit`. Shadowed names and polyfills are not reported.
- `undeclared-import` now names the nearest package.json it was checked against.

- **An import of a package no manifest declares is reported (`undeclared-import`, high,
  edit-scoped).** This is the hallucinated dependency: TS/JS `import`, `export … from`,
  `require()` and `import()` of a package that no package.json declares (any from the file up to
  the root, so hoisted workspace dependencies count), and Go import paths that neither the
  standard library, the module, nor a go.mod `require` provides. Unlike
  eslint-plugin-import, a package that does not resolve is still judged. Node builtins, scheme
  imports (`node:`, `cloudflare:`…), `#` subpath imports, tsconfig aliases, workspace members
  (from `workspaces` / pnpm-workspace.yaml, installed or not), import-map keys (`*importmap*.json`,
  `deno.json`), and `@types/x` for a type-only import are accepted. The go.mod `require` parser now
  lives in one place (`parseGoRequires`).

- **Go: an error checked and then replaced by nil is reported (`nil-error-return`, high,
  edit-scoped).** Inside `if err != nil`, a `return` whose error result is the literal `nil`
  while the block never uses `err` hands the caller success for a failure. This is golangci-lint's
  `nilerr`. Logging, wrapping, `errors.Is`, or any other use of the error exempts the block, as
  does `//nolint:nilerr` or `//lint:ignore nilerr`.

- **`silenced-check` reads Go skips and Vitest `.fails`.** An added unconditional `t.Skip`,
  `t.Skipf` or `t.SkipNow` in a `_test.go` file, and an added `it.fails`/`test.fails` (which passes
  only while the code fails), are reported unless a comment says why. A skip under an `if` (the
  documented `testing.Short()` idiom) is not reported.

- **A test weakened in the same edit as its code is reported.** `weakened-test` (high, gating,
  edit-scoped) reads the edit's test-file diffs (files matching the coverage `testGlobs`, whether or
  not the audit judges them) and reports removed assertions not replaced by others, a value matcher
  loosened to `toBeDefined`/`toBeTruthy` on the same subject, and an added `try` whose catch asserts
  nothing. The finding sits on the changed code under test and names the test line. A test-only
  edit is not reported.

- **An edit that short-circuits code is reported.** `unreachable-code` (an unconditional return,
  throw, break, continue, goto or panic with statements after it; ESLint no-unreachable, go vet
  unreachable) and `constant-condition` (a literal test, or one made constant by `|| true` /
  `&& false`; ESLint no-constant-condition) are high, gating and edit-scoped: they judge only lines
  the edit adds and name the lines that can no longer run. A guard clause and `while (true)` are
  not reported.

- **Production code that behaves differently under test is reported.** `test-environment-branch`
  (high, gating, whole-file) reports a comparison of `NODE_ENV` (or Vite's `MODE`) with `"test"`, a
  read of Jest's `JEST_WORKER_ID` or Vitest's `VITEST*` markers, and Go `testing.Testing()` outside a
  `_test.go` file. `process.env.CI` is not read: it means a CI machine, not a test. Test files are
  excluded by the project's configured paths.

- **Duplication rules compare code across files.** `dry/duplicate` and `dry/structural-similarity`
  now report a copy whose original is in another file of the project (a helper copied into a
  sibling module, a component shared by two apps, a script copied into a second directory), in
  TypeScript, JavaScript, Go and Lua. A file's first copy is reported against the earliest
  occurrence; repeats within one file are reported as before, and no existing finding changes. A
  block copied verbatim from another file is reported once, as `dry/duplicate`. The structural
  pass compares only candidate pairs that can reach the similarity threshold (prefix filtering on
  the rarest skeleton bigrams), about 1.8× the per-file pass's time on recall-protocol.
- **Go cover profiles import as measured coverage.** `code-audit coverage import cover.out` reads
  `go test -coverprofile` output alongside LCOV and Istanbul. Module-qualified paths map to the
  repository through `go.mod`'s module path; a function whose opening block never ran is imported
  as uncovered, so `uncovered-risk` reports it. A malformed line fails the import with its line
  number, and nothing from that profile is stored.
- **`loop-query` follows a call out of the loop (Go and TypeScript).** A loop that calls a function which
  runs a query, itself or through the functions it calls, is reported at the call, with the
  calls on the way and the query's file and line. Calls are followed by declared types: a
  method's receiver, its fields across packages, imports, and an interface to the types
  that implement all of it. A call that can't be resolved that way is not guessed by name.
  - **Expect new `loop-query` findings in Go code that keeps its SQL behind a store.**
  - Not reported, because a pass is not a query per item: a function that first returns a
    value it already holds (`if v, ok := cache.Get(id); ok { return v }`), a call on the way
    out of the loop, a branch for one named element (`if path == "title"`), a fixed count
    (`range 25`), a batch step (`i += size`), a worker that polls, and a function literal
    the loop only stores.
  - TypeScript follows the call too: to a function the file declares, an imported function
    (named, aliased, default or namespace import), or a method of the caller's class through
    `this`. A call on any other value (`svc.load(id)`) names no type, so it is not followed.
    A TypeScript helper that first returns a value it holds (`const hit = cache.get(id); if (hit)
    return hit`, or `if (cache.has(id))`) queries only on a miss, so a loop calling it is clean.
    As in Go, a TypeScript loop stepping by a batch (`i += size`) runs once per batch, not per item,
    for a query written in it too; and a call counts only in a loop that walks data, so a polling
    loop (`while (running)`) is clean.
- **Go: a query written in the loop itself gets the same checks** (`loop-query`). A loop that
  steps by a batch (`for i := 0; i < n; i += 1000`), and a query on the way out of the loop
  or in a branch for one named element, are no longer reported as an N+1.
- **Go: a lock taken and never released is reported** (`conventions/usage-pair`). Go
  marks a release itself: the call a `defer` runs. Where a package's functions call
  `R.Lock()` and then `defer R.Unlock()`, a function that calls `R.Lock()` with no
  `R.Unlock()` on the same value is reported once. Only a deferred call can be the
  release, so reverse pairs and methods that merely co-occur are never learned.
- **Go: an error discarded with `_` is reported** (`error-handling`):
  `data, _ := os.ReadFile(p)`. It fires only when the callee is known to return an
  `error` last: standard-library functions come from a table generated from the Go
  toolchain itself, same-package functions from their declarations. Unknown callees and
  method calls stay quiet. Exempt:
  - functions the Go docs say cannot fail (`crypto/rand.Read`);
  - `fmt.Fprint*` into a `bytes.Buffer` or `strings.Builder`;
  - any line under a golangci-lint `//nolint` naming `errcheck` (or a bare `//nolint`),
    honored as the team's reviewed suppression.

### Fixed

- **Go SQL checks follow a clause builder written as a local closure.** A closure bound once with `:=` and only ever called in its function (`addClause := func(cond string, v any) { … fmt.Sprintf(cond, n) … }`) now has its parameter judged by the arguments of those calls, and `fmt.Sprintf` with a non-literal format is value-free when the format and every argument are. A WHERE list built only from literal `col = $%d` formats is no longer reported; one call passing a caller-chosen column still is. memos: dynamic-sql-construction −1 (memo_attachment.go:242, nine literal column names); the evaluation repo: sql-injection-risk −2 (both the card's false positives); openstatus and owncast unchanged; nothing added.
- **Go SQL checks no longer report numbered placeholders as injectable.** A parameter or local declared with a numeric or bool type (`func placeholder(n int)`) can print only digits or true/false, and `fmt.Sprint`/`fmt.Sprintln` of such values print nothing else, so `"WHERE id = " + placeholder(1)` with `placeholder` returning `"$" + fmt.Sprint(n)` is value-free. memos head: sql-injection-risk 57 → 22 and dynamic-sql-construction −25, every removed site a WHERE or IN list of `$n` placeholders (read by hand); the site splicing filter-engine SQL (`memo_relation.go:131`) is still reported. openstatus, owncast and the evaluation repo are unchanged.
- **`unescaped-html-interpolation` no longer reports a number or boolean member.** `${item.count}`
  was reported though the same file declares `count: number` on item's type (usememos/memos
  UsageHeatMap.tsx). A member is skipped when its object is a parameter annotated with a type the
  file declares (interface, object type alias, or inline object type) and the property is number,
  boolean or bigint (optionally `| null`/`| undefined`). A type declared elsewhere is still reported.

- **A daemon stuck in an audit no longer spins forever.** An analysis that never returned blocked the
  daemon's event loop, and with it the idle timer and the SIGTERM handler: one daemon ran at 100% CPU
  for over a day and ignored `kill`. A watchdog thread now kills a daemon whose event loop stays
  blocked past `CODE_AUDITOR_DAEMON_STALL_MS` (default 2 minutes), logs why, and records the stall
  beside the daemon log. For the next hour a hook-mode `changed` reports a broken run that names the
  deadline and the log (exit 1) instead of passing silently, and no daemon is restarted into the same
  stall; `code-audit daemon start` retries, and a seed that completes clears the record. While an
  audit runs, SIGINT and SIGTERM keep their OS default and end the process at once; the graceful
  handlers return when it finishes. `--foreground` now logs the daemon's status transitions, which it
  documented but never printed.

- **A monorepo app's own tsconfig now resolves its imports.** `@/components/db` in
  `apps/dashboard/src/...` resolves through `apps/dashboard/tsconfig.json` (`"@/*": ["./src/*"]`,
  targets from that config's directory or its `baseUrl`), as tsc does: the nearest tsconfig at or
  above the importing file governs it. Before, only the project root's config was read and `@/`
  was guessed as root, `src/` or `app/`, so a nested app's receiver imports read as unresolved and
  their DB calls as unobservable. On openstatus the unproven DB-access sites fall from 2,348 to 922
  with every rule's finding count unchanged; no `@/` import remains unresolved.

- **An audit of a project with generated protobuf Go no longer hangs.** The Go SQL-safety reader
  judged each helper's return values afresh at every call: on a generated `*.pb.go` file (thousands
  of same-named accessor methods across types) that re-judging, plus a whole-file scan for every
  callee and a parent-chain climb to the file root, took one file past a minute and a whole project
  past ten. Each file's declarations and imports are now indexed once, the root is read directly,
  and a helper's verdict is judged once per file and reused wherever the path it would take is
  unchanged. Verdicts are identical to before on 2,024 real Go files; the slowest generated file
  went from 63 s to under 1 s.

- **Ledger staleness no longer misses an edit made in the same filesystem tick as the snapshot.**
  The cheap check trusted an unchanged newest mtime; on a filesystem with coarse timestamps (1-2 s),
  an edit right after the run was recorded kept the mtime and read as "not stale". A snapshot whose
  newest mtime is within 2 s of when it was hashed is now re-hashed instead ("racily clean", as git
  calls it).
- **Martin abstractness is measured again.** The scan for exported types and interfaces called
  `require('fs')` in an ES module, where `require` is undefined; the error was swallowed, so every
  directory reported abstractness 0 (and distance from the main sequence was skewed). It now reads
  files with an ES import.
- **`unknown-table` reads warehouse DDL and stops judging schemas the repo does not own.** A
  `CREATE TABLE` using warehouse column types (`NUMBER`, `TIMESTAMP_NTZ`, `VARIANT`, …) used to fail
  to parse, so its table read as unknown; those types now read as standard types. A schema-qualified
  reference is judged only when a migration creates a table in that schema: a schema whose DDL comes
  only from setup or load scripts may hold tables loaded from outside the repo, so its other
  references are no longer reported. A `CREATE TABLE` the parser still rejects is now reported as a
  `cannot-fire` diagnostic (it used to vanish silently), and references to its table are not judged.
- **Drizzle reads and writes count as table usage.** The Drizzle adapter never ran in an audit (Prisma claimed
  every `.ts`/`.js` file). `db.insert(t)`, `db.update(t)`, `db.delete(t)`, `.from(t)`, `db.query.t.findFirst()` and
  relation reads through `with: { … }` now record usage of the table `t` declares, so the cross-domain lifecycle
  rules, `multi-table-write` and `too-many-queries` judge Drizzle tables instead of skipping them. A table object
  handed to a library (`DrizzleAdapter(db, { usersTable: viewer })`) is left out of the lifecycle rules.
- **loop-query no longer follows a TypeScript call that runs once or inside a transaction.** A call under
  `case 'x':` (or `if (k === 'x')`) on a key the loop binds runs for one element, and a loop inside a
  database transaction is one unit of work, as the direct rule already treats it.
- **The style index writes a sync in one transaction**, not one commit per changed file.
- **A stream's `'end'` event no longer proves its receiver a database.** `res.on('end', …)` was read as
  Postgres's `END` (COMMIT), so every call on that stream counted as a query. A one-word transaction
  marker now counts as SQL only in upper case (`END`, `BEGIN`).
- **TypeScript class methods are in the run's function index.** Every class method was
  left out, so the call graph and the rules that read it saw no TypeScript method. A method
  is now indexed with its class, and a call through `this` reaches the method of that class
  only. A call into a method from outside its class is not linked: it names no type.

- **Auditing a subdirectory resolves packages the way Node does.** An audit rooted below
  its `package.json` (`code-audit audit --path src`, or one package of a workspace) read
  no declared dependencies, so calls on ordinary libraries were listed as database calls
  it could not judge (333 such `chalk` calls in this project's own `src/`). Declared
  dependencies now come from the nearest `package.json` up the tree, and bare imports
  resolve from the importing file up to the filesystem root.
- **The "cross-domain requires schema_usage data" warning no longer prints on every fresh
  audit.** It read the index before the run had written it. It now prints only when the
  run itself found no SQL that touches a table, and says which rules that leaves with
  nothing to judge.


Three fixes found by auditing a real Go/TypeScript monorepo.

### Fixed

- **`no-validator-reachable` works in `code-audit audit`.** The call graph it (and
  `multi-table-write`'s callee expansion, and `uncovered-risk`) reads was taken from the
  code index, which a plain audit never fills, so the rule could not fire in any
  language. The graph is now built from the audit's own functions: a call resolves in
  the caller's file, then its directory, then to the one function of that name in the
  project.
  - **Expect new `multi-table-write` findings**: a function is now charged with the
    writes its direct callees make (recall-protocol 11 → 22, each one a multi-table
    write outside a single transaction).
  - The same SQL written in several functions was attributed, for schema usage, to the
    first of them; each call now gets its own.
  - `uncovered-risk` cannot rank in a plain audit yet (risk scores and test files never
    reach the run). It now reports `incomplete` and says why, instead of flagging
    every exported function.
- **`sql-injection-risk` never calls a query it could not judge clean.** A query whose
  database object could not be proven a handle (for example a constructor parameter
  typed `Pool` with no `node_modules`) was recorded as inspected-clean and listed
  nowhere. It is now a `cannot-fire` site, and every rule it could have fired for reads
  `incomplete`, naming the count, never `clean`.
- **Go: SQL built from a constant in another file of the same package reads as that
  constant's text.** `"… WHERE " + scope`, with `scope` declared in a sibling file,
  read as an unknown value, so `missing-org-filter` reported queries that do filter by
  tenant. Constants from other packages are not consulted.


Go now gets the same rules TypeScript does. Every rule states, for TypeScript, Go and
Lua, whether it reads that language, is inapplicable to it (with a stated reason), is
covered by another rule, or (Lua only) is not supported yet, and `tsc` rejects a rule
that does not say. A test runs every rule that claims Go against a real Go fixture.

**Check your results after upgrading.** A Go codebase will see many new findings
(documentation, DRY, SOLID, conventions, data access), and a Go/TypeScript monorepo
fewer false ones.

### Changed

- **Findings in generated files are not reported by default (`excludeGenerated: true`).**
  A file is generated when a line `// Code generated <anything> DO NOT EDIT.` comes before
  its first non-comment text: Go's documented convention (https://go.dev/s/generatedcode),
  which protoc, sqlc, Wire, mockgen and many TypeScript generators emit. Generated files are
  still read as context (Wire's `wire_gen.go` is what imports your provider packages, sqlc's
  `db.go` declares the handle your queries use), and a `generated-excluded` run diagnostic
  names them. Set `"excludeGenerated": false` to report their findings too.
- **`analyzerConfigs.secrets` is removed and is now a config error.** `hardcoded-secret`
  judges the value, not the variable name: a documented credential format (AWS, GitHub,
  Stripe, Slack, Google, Anthropic, OpenAI, npm, SendGrid, Twilio, JWT, bearer, private
  key), or a value with a credential-shaped name that is not a placeholder. Its only
  option, `checkHardcodedSecrets`, has nothing left to switch. Delete the `secrets` block.
  To silence one false finding, use `code-audit dismiss <fingerprint>`.
- **`break-cycles`, `reduce-coupling` and `review-orphans` are retired.** They always
  reported at file `(multiple)` line 0, which the hook contract drops, so they never
  reached a user in any language. The same advice now rides on `circular-dependency`,
  `tight-coupling` and `orphaned-nodes` as their resolution. Baselines and dismissals
  naming the old IDs are tombstoned in `ruleAliases`.
- **Convention-mining defaults are now stated where they apply** (`minCorpus` 20,
  `pairConfidence` 0.9). The miner always used these values, but `print-config` listed
  30 and 0.95, and project settings in `analyzerConfigs.conventions` never reached the
  miner. They do now.
- **`analyzerConfigs["cross-domain"].validatorBypass` and `.coverage` can be set.**
  Config validation rejected both, so `no-validator-reachable` and `uncovered-risk` could
  not be enabled. Both still need a call graph, which `code-audit audit` does not build
  yet, so they report `incomplete` with that reason, never `clean`.

### Fixed

- **Go: methods are read.** tree-sitter-go emits methods as `method_declaration`, which
  the adapter did not recognise, so every Go method was invisible to file symbols,
  documentation, struct sizes and the call graph. A method declared in a different file
  from its struct is kept, and reported as a method.
- **Go: SQL injection judges the SQL argument.** Not reported any more: literal SQL
  joined with package constants (with `+` or `fmt.Sprintf`), a concatenation in a bound
  value, `pgx.Identifier{…}.Sanitize()` and `pq.QuoteIdentifier`, and WHERE clauses built
  from `$%d` placeholders. Concatenating a parameter or a raw identifier still fires.
- **Go: `too-many-queries`, `error-handling` conventions and the DRY shape rules read
  Go.** A DB field declared in another file of the package counts, `fmt.Errorf("…%w")`
  and `errors.Wrap` are wrap shapes, and struct literals and selector chains are compared.
- **Go struct tags are not duplicate strings.** `json:"id"` on many fields annotates
  each field. The same goes for JSX attribute values (unchanged).
- **A call chain rooted at an imported package is not `similar-expression`.** For
  example `log.Ctx(ctx).Error().Err(err).Msg(…)`: the chain uses the library's API, it
  is not duplicated logic.
- **Cross-language schemas: Go fields are compared by their JSON names, and only real
  pairs are compared.** A tagged field was reported missing on one side and extra on the
  other. TS member types carried their `: ` and never matched. A Go struct and a TS
  interface are now compared only when they share at least half their wire field names,
  not just a type name.
- **Lifecycle rules (`written-never-read`, `read-never-written`) skip an ORM table that
  something imports.** Builder reads such as Drizzle's `.from(table)` are not visible to
  the rule. A declared table that nothing imports is still judged.
- **PostgreSQL SQL reads its columns.** node-sql-parser's PostgreSQL column and INSERT
  shapes were unread, so `missing-org-filter` misfired under `postgresql`.
- **TypeScript object-literal methods are measured.** A method not on a class in the
  same file (an RPC service implementation object) was dropped from `function-length`
  and `method-complexity`.
- **`coverage.testGlobs` default includes Go's `*_test.go`.**

### Fixed: SQL injection and data access (Go and TypeScript)

- **A value the code itself fixes is not caller-chosen.** These are now value-free:
  - the result of a function whose every return is a constant;
  - a value or field checked against a strict identifier pattern before use (Go
    `if !re.MatchString(x) { return … }`, TS `if (!/^…$/.test(x)) throw`), and a
    validator function that does that check;
  - a parameter every in-package call fills with such values;
  - a field of an element of a package-level list of literals that no code writes;
  - a constant from a sibling file of the same Go package.

  One identifier-pattern rule serves both languages.
- **Missed injections now reported:**
  - TypeScript accepted any regex as a guard, so `/^.+$/` or a multiline pattern
    cleared an injectable value. Only an anchored identifier-only pattern counts now.
  - A check nested under a condition no longer clears the value on every path
    (TS and Go).
  - In Go, a comment inside an argument list was taken for the query, and a
    `.Scan` chain hid the real call.
  - `r.db.Query(…)` is a database call by the struct field's type, whether or not
    its SQL parses.
- **Go names resolve in the function that binds them,** not in whichever function of
  the file bound the name first.
- **`loop-query` is no longer reported for:**
  - a loop over a fixed literal list;
  - keyset pagination (a `LIMIT`ed query whose cursor the loop advances);
  - bounded retries.

  A query built with `+` inside a loop is now a candidate.
- **SQL reading:**
  - `$1` placeholders parse when no dialect is detected.
  - A CTE body's tables are read.
  - A `FROM` of bound parameters (`(SELECT $1 AS tenant_id) p`) reads no table, so
    it is neither `unfiltered-query` nor `missing-org-filter`.
- **`hardcoded-connection`:** a bare scheme (`"postgres://"`) or an elided host
  (`"postgresql://..."` in help text) is not a connection string. `postgresql://`
  and `mongodb+srv://` are now recognised.

### Fixed: conventions, DRY and concurrency

- **`conventions/usage-pair`:**
  - A call through a function's own local or parameter (`ctx, cancel :=
    signal.NotifyContext(…); defer cancel()`) is not a call to a project function
    named `cancel`.
  - A method of a call's result (`db.prepare(sql).bind(x).run()`) is not a call to
    the project's own `run`.
  - A helper whose every caller makes the companion call (one that runs under its
    callers' lock) is not reported.
  - A same-directory helper may make the companion call.
- **`duplicate-string-literal`:**
  - URL route paths are names, not duplicated values.
  - In Go, only the positions goconst counts are counted. Error, log and HTTP text
    passed as call arguments is not a duplicated value. TypeScript still counts
    call arguments, as sonarjs does.
- **`dry/similar-expression` compares a Go struct literal's `Field=value` pairs,** not
  its field names. **`struct-size` counts untagged fields.**
- **`concurrency` (Go) is reported at the unguarded write** to a captured variable. It
  is no longer reported for a goroutine that writes nothing it captured, writes its
  own slice element, uses `atomic`, or only sends on a channel. A `WaitGroup` no
  longer hides a race.
- **A rule whose input facts are incomplete for some file says so** in its coverage
  reason, and its count is a floor. Before, the gap showed only as a missing count.

## [5.6.1] — 2026-12-14

5.6.0 was tagged but never published to npm. 5.6.1 replaces it: it carries everything
listed under 5.6.0 and 5.5.0 below, plus this section. Upgrading from 5.4.1, read all three.
The 5.6.0 note that `test/` and `tests/` directories are now audited no longer applies:
they are now excluded by default (see Changed).

### Fixed

- **Go: files in an imported package are no longer reported `unreferenced-module`.** Go
  imports were never resolved, so every Go file outside an entry point was reported (owncast:
  171 of 235 Go files). Import paths now resolve through the nearest `go.mod` to every file
  of the package, vendored dependencies resolve through `vendor/`, and `package main` is an
  entry point.
- **`unescaped-html-interpolation` follows a template passed as `replace()`'s replacement.**
  ``el.innerHTML = s.replace(re, `<mark>${u.k}</mark>`)`` was missed: the flow followed only the
  receiver. The replacement argument is now followed too; the pattern argument is not.

### Changed

- **`test/`, `tests/` and `spec/` directories are excluded by default.** 5.6.0 audited
  them (no default named them), which buried real findings under test code (knex: +488).
  They are now in the default `excludePaths`, beside the test-runner globs. It is still
  configuration: `code-audit print-config` shows them, and a project that wants its tests
  audited sets `excludePaths` (which replaces the defaults).
- **A committed Next.js static export (`_next/`) is excluded by default**, like `.next/`.
  Its minified, hash-named bundles produced thousands of style findings (owncast: about
  2,800 from `static/admin/_next`).

### Added

- **Minified files are named, not dropped.** An analyzed file that looks minified (mean
  line length over 500 characters, judged on its first 64 KB) gets a
  `likely-build-output` coverage diagnostic, shown under "Coverage gaps", pointing at
  `excludePaths`. The file is still analyzed: only configuration excludes files.

## [5.6.0] — 2026-12-13

5.5.0 was tagged but never published to npm. 5.6.0 replaces it: it carries everything
listed under 5.5.0 below, plus the changes in this section. Upgrading from 5.4.1, read both.

### Changed — check your results after upgrading

- **Test files are decided by `excludePaths` alone.** Every built-in "is this a test
  file?" rule inside the analyzers is gone. The default `excludePaths` now carries each test
  runner's own convention instead: `*.{test,spec}.{ts,tsx,js,jsx,mts,cts,mjs,cjs}`,
  `__tests__/`, `*.test-d.{ts,tsx}`, `*_test.go` and `*_spec.lua`.
  - No default names a `test/` or `tests/` directory, so code there is now audited by
    every analyzer. To keep it out, add `"**/test/**"` (or similar) to `excludePaths`.
  - Setting `excludePaths` replaces the defaults; it does not add to them.
  - `analyzerConfigs.*.skipTestFiles` is now a config error, and the message points
    at `excludePaths`.
- **The defaults apply with no config file.** A project without `.codeauditor.json` now
  gets the default `excludePaths` and `includePaths`, as `code-audit print-config` always
  said. Default `includePaths` come from discovery's own extension list, so `.json` and
  `.toml` files are no longer dropped. The default `build` exclude is anchored at the
  project root (`build/**`), so a nested route directory named `build` is still audited.

### Fixed

- **Brace globs match.** `{a,b}` alternation in `excludePaths`/`includePaths` matched
  nothing before, so the default test globs excluded nothing. Globs are now compiled with
  picomatch, relative to the project root.
- **`analyzerConfigs.dry.excludePatterns` works.** It had no effect on either DRY path. It
  now uses the same matcher as `excludePaths`, and an invalid value is rejected.
- **Dependency graph:**
  - It no longer drops every file whose path contains `test` or `spec` (for example
    `inspect.ts`, `attestation.ts`, or any project under `latest/`).
  - A member call such as `client.conversations.history()` no longer counts as a call to
    an unrelated free function named `history` in another file. Calls through a namespace
    import (`ns.fn()`) still resolve.
  - A cross-file call no longer resolves to a nested closure in another file.
- **Schema:** a JSON file is no longer checked against the project's only schema just
  because it is the only one. Data is paired with a schema by name or `schemaDataPairs`.

## [5.5.0] — 2026-12-08 (tagged, not published)

### Added

- **Lua is a supported language** (tree-sitter-lua). `.lua` files are discovered,
  indexed and audited:
  - **Complexity and size.** Function complexity and length readings use luacheck's
    count.
  - **Duplication.** Duplicated string literals and code blocks are reported across
    files.
  - **Module graph.** It follows literal `require`s, WoW-style `.toc` load lists and
    `.xml` entry points, and the addon namespace (`local _, ns = ...`).
    `unreferenced-module` reads the graph, and `circular-dependency` reports Lua
    module cycles.

### Fixed

- **SQL reading (schema / data-access).** Fewer false "unresolved query" and
  `cannot-fire` diagnostics; knex `cannot-fire` drops from 14,353 to 632. In detail:
  - **Not mistaken for queries any more:** bind values, batches of prepared
    statements, `Map` fields, Durable Object namespaces, the rows a DB wrapper
    returns, and identifier or non-SQL string arguments.
  - **Literal SQL is now read:** SQL behind a constant bound to a ternary or to a
    concatenation of literals, and SQL composed from constants.
  - **Wrappers:** SQL forwarded through a wrapper's parameter (including D1 REST
    wrappers) is checked at the wrapper's callers.
  - **Parsing:** `COLLATE` clauses and FTS5 `MATCH` parse. `extractTableNames` reads
    `UNION` branches and expression subqueries.
- **`orphaned-nodes`:**
  - **More references count:** any identifier in a value position counts as a
    reference, which removes false orphans such as re-export lists and defaults.
  - **Inbound edges only:** a function counts as reached only by an edge into it, so
    an uncalled function that calls others is now reported.
  - **Go entry points:** Go's `func main` and `func init` are never reported, since
    the Go runtime calls them.
- **Scoped runs no longer claim an absence:** `unreferenced-module`,
  `read-never-written`, `written-never-read` and the in-repo import checks no longer
  report something missing when the thing is just outside the audited scope.
- **`duplicate-string-literal`** skips a test assertion's expected value.
- **`solid/open-closed`:**
  - An `instanceof` that narrows a caught value is exempt.
  - A class declared on line 1 resolves to its own node.
- **Index location:** `search`, and every reader that has no project root, finds the
  audit's index under `CODE_AUDITOR_DATA_DIR`. A user of the old flat
  `<data_dir>/index.db` is told once that it is no longer read.
- **Coverage panel:** names the share of the tree it did not read ("N of T files not
  analyzed"). A path counts as TypeScript only for real TS/JS extensions.

Corpus deltas for this release are recorded, each attributed to a named commit, in
`specs/corpus-baselines.md` ("Release 5.5.0").

## [5.4.1] — 2026-10-25

### Fixed

- **NodeNext `.js`/`.jsx` import specifiers now resolve to their TypeScript
  source.** In a NodeNext ESM project the import `import { SimplifiedConfig }
  from './types.js'` names the *compiled* `.js` output, but the source on disk
  is `types.ts` — so the resolver reported `does not resolve to an in-repo file`
  and left every dependent site `unproven`. `resolveFile` (the one
  `resolveSpecifier` seam shared by `receiverProvenance` and
  `receiverResolution`) now strips a `.js` specifier back to `.ts`/`.tsx`/`.d.ts`
  (and `.jsx` to `.tsx`/`.ts`/`.d.ts`) in extension order, preferring the literal
  compiled file when it exists. This closes GH #10: 72 `unresolved-import` sites
  and ~1000 `unproven` sites on a 53-file ESM TypeScript project now resolve to
  real in-repo declarations.

## [5.4.0] — 2026-10-23

### Added

- **Dismissal telemetry opt-in now has three methods, applied in precedence
  order.** A per-invocation flag (`code-audit dismiss --telemetry` sends just
  that one dismissal; `--no-telemetry` suppresses one), an environment default
  (`CODE_AUDITOR_TELEMETRY=1|0` for headless/CI runs), and the persisted choice
  (`code-audit telemetry enable|disable`, or the `telemetry` MCP tool). The
  per-invocation flag wins over the env var, which wins over the persisted
  config — and nothing is sent without one of the three.

- **A bare opt-in now "just works" against the hosted feedback service.** When
  telemetry resolves ON but no endpoint is configured — as with a one-shot
  `--telemetry` or an env-var opt-in — the shipped default endpoint
  (`https://code-auditor-dismissals.ben-a-hammond.workers.dev/ingest`) is used.
  Self-hosting remains an opt-out override via `--telemetry-endpoint` or the
  `telemetry enable --endpoint` value.

### Fixed

- **`--no-telemetry` was advertised but not registered.** Commander does not
  auto-negate a `--telemetry` flag into `--no-telemetry`, so the documented
  `--no-telemetry` produced an "unknown option" parse error. Both flags are now
  declared explicitly, giving the true tri-state (absent / on / off).

## [5.3.3] — 2026-10-18

### Changed

- **`dry/structural-similarity` now runs unconditionally in every path — the
  dead `checkStructuralSimilarity` key is gone, not just unread.** The migrated
  phase rule has ignored the key since the phase migration, but the legacy
  `UniversalDRYAnalyzer` still read it and defaulted it off, so a config that
  never mentioned it silently skipped the structural arm on that path. The key
  (default, interface field, and reader) is deleted entirely, and both paths now
  run the structural comparison unconditionally — the surviving, correct
  behaviour. This is a **behaviour change, not a dead-key cleanup**: every user
  whose config didn't explicitly enable structural similarity now sees
  `dry/structural-similarity` findings they didn't before. At the default
  `similarityThreshold: 0.85` that is 416 findings across the seven bench
  corpora, concentrated in generated/repetitive code rather than hand-written
  duplication. The threshold is unchanged: dropping it to catch the
  `mergeClusters`/`splitCluster` near-twin in `endless-guessing` (31 lines each,
  0.6494 bigram-Jaccard — well under 0.85) would add ~226 findings (a ~54%
  increase) without meaningfully separating real duplication from template
  repetition, so 0.85 stays.

## [5.3.2] — 2026-10-18

### Fixed

- **`function-documentation`'s `docsMinLines` floor was removed entirely in
  5.3.1 instead of scoped.** The floor is restored and applies to non-exported
  functions only: an exported function with no doc comment is flagged at any
  length (a one-line exported predicate is still part of the surface callers
  import), while an unexported helper under the floor is below the bar. This keeps
  the 5.3.1 intent — short exports like `hasRejectedTerm` are no longer swallowed —
  without turning internal one-line helpers into documentation findings.
- **`react` inline-function-prop gated only the `onClick` arm and missed
  hyphenated custom elements.** The `isIntrinsicElement` discriminant now lives in
  the shared inline-handler classifier so every `on*` handler prop goes through it,
  and the tag predicate accepts hyphenated custom-element names (`<my-widget>`) as
  intrinsic host elements.
- **`BUILTIN_PATH_PROFILES` was left as an empty list instead of removed.** An
  empty list invites the neighbouring reading "there are built-ins, there just
  happen to be zero today"; the built-in merge and name-replacement machinery is
  now deleted entirely, and the project-config path-profile mechanism is unchanged.
- **`dry/structural-similarity` lacked an end-to-end pin.** Added an e2e check that
  two functions sharing the same five-step transactional body report a
  structural-similarity finding. The rule seeds unconditionally — `checkStructuralSimilarity`
  defaults to `false` but is no longer read by the migrated rule, so the zero a
  bare-config run produces comes from `minLineThreshold` / `similarityThreshold`,
  not a default-off switch.
- **The cache GC deleted directories silently.** The prune of superseded CLI copies
  and abandoned project indexes ran fire-and-forget with its result discarded, so a
  user whose index vanished could not see that the tool collected it. The audit
  output now reports what the GC collected on that run.

## [5.3.1] — 2026-10-17

### Fixed

- **`react` inline-function-prop fired on intrinsic DOM elements.** The rule
  reports an inline `onClick={() => …}` only because a fresh reference each render
  defeats a *memoized* component's memoization. An intrinsic element (`<button>`,
  `<div>`) is never memoized, so the old check — which fired on any inline prop
  regardless of receiver — was 12/12 false on the fixture. It now keys on the
  receiver's tag name and skips intrinsic elements.
- **`duplicate-import` flagged a type-only import as a duplicate of a value
  import.** `import type { X } from 'm'` beside `import { Y } from 'm'` is a
  separate declaration kind (erases at compile time, emits no runtime binding), so
  the two never collide. The import fact now carries `isTypeOnly`, and the rule
  groups on `source` + import kind instead of `source` alone.
- **`sql-injection-risk` missed two declaration shapes.** A `for (const t of
  ['a', 'b'])` inline-literal iterable is now resolved as a static value (every
  loop value is a compile-time constant), and a bare `if (!/regex/.test(x)) throw`
  whitelist guard is now recognised as the inline analogue of a `validateX(x)`
  guard call — both previously left a substitution reading as attacker-controlled.
- **`duplicate-string-literal` flagged repeated markup attribute values.** An
  SVG/JSX attribute value (`fill="var(--fleece)"`) is markup, not a factorable
  code literal; the producer now marks it `isMarkupAttribute` from the node's
  `jsx_attribute` parent, and the rule skips it.
- **`conventions/error-handling` reported an opaque confidence percentage.** The
  message named `N%` without naming the population the percentage was over. It now
  states the raw counts (`X of Y error-handling functions in this directory`), so
  the reader can size the population instead of an unreproducible figure.
- **A compiled-in "scripts-and-tests" profile silently excluded scripts, tests,
  and fixtures from the blocking gate.** That is a hand-maintained exemption list
  baked into the binary — the same defect as a suppression file, just shipped.
  `BUILTIN_PATH_PROFILES` is now empty; scripts/tests/fixtures gate like any other
  file unless a team declares an explicit opt-out in its own `.codeauditor.json`.
- **`dry/structural-similarity` pairs were only seeded behind
  `checkStructuralSimilarity`.** §10 made config *tune* similarity, never *select*
  which pairs the divergence tracker sees, so the migrated rule runs unconditionally
  but the seed still gated — leaving `dry/diverging-clone` with no sub-1.0 rows to
  observe a decline from. Structural pairs now seed unconditionally.
- **`function-documentation` skipped short exported functions via a
  `docsMinLines` size floor.** The floor answered "is this function long enough to
  matter?" instead of the rule's own "is this function undocumented?", swallowing
  short-but-real exports like `hasRejectedTerm`. The size gate is removed (it
  survives only in the param/return *tag* completeness check).
- **The `schema` unproven-site total surfaced nowhere as per-rule risk.** 465 raw
  `cannot-fire` sites reported as a single analyzer total, hiding which rule may
  have under-reported. Each site now carries its `affectedRules` and `cause`, and
  `summary.unprovenSitesByRule` plus a CLI breakdown surface them per rule.
- **The tool's own cache grew without bound.** Superseded pinned-CLI copies
  (`cli/<version>`) and abandoned project indexes (`projects/<hash>`) accumulated
  under the fallback OS cache with no reaping. A two-layer GC now prunes pinned-CLI
  copies whose version differs from the running one and project indexes older than
  30 days — process-scoped, fire-and-forget, and never touching a user
  `CODE_AUDITOR_DATA_DIR` or the consuming repo.

## [5.3.0] — 2026-10-17

### Changed

- **`verify:gate-budget` now asserts deterministic work, not CPU time.** The
  blocking gate's budget was a CPU-time figure that jittered with machine load
  under `verify:close`'s own sustained load. It now asserts a receiver-resolution
  count, single-sourced in `src/config/defaults.ts` and read by both the CLI and the
  verifier, so they can never drift. The wall/CPU-time measurement moved to
  `bench/gate-timing.mjs` as a measurement (always exits 0), not a gate.
- **The CLI's displayed budget reads the single source.** The `cli.ts` display
  literal now reads `gateBudgetResolutions()` instead of a hard-coded number.
- **The gate budget's env knob is single-sourced and liveness-pinned.**
  `CODE_AUDITOR_GATE_BUDGET_RESOLUTIONS` (with `0` as a valid "always fail"
  override) is in the env-tunable single-source test and drives the gate-liveness
  test, so a re-expressed gate that stopped tripping is caught, not silently
  skipped.

### Fixed

**A clean install of 5.2.0 did not run 5.2.0 — the shipped manifests pinned a
stale CLI version.** `server.json` (the MCP-server manifest) declared
`code-auditor-mcp@5.0.2` while `package.json` and the rest of the release were
5.2.0, so a clean install resolved the 5.0.2 package and the plugin hook's
`resolve_pinned_bin` installed exactly that stale version. The three shipped JSON
manifests that carry the CLI version as published data — `plugin/.claude-plugin/plugin.json`
(the plugin manifest `hook-common.sh`'s `plugin_version()` reads),
`server.json` (the MCP-server manifest), and `.claude-plugin/marketplace.json`
(the marketplace listing) — now derive their `version` from `package.json` at
build time via `scripts/write-manifest-version.mjs` (run as
`build:manifest-version`), the same generated-file pattern as
`src/version.generated.ts`. `verify:version-fresh` now asserts every one of them
equals `package.json`, so a release that forgets to re-stamp the manifests fails
the gate instead of shipping a stale pin.

## [5.2.0] — 2026-10-15

### Action may be required

Four changes may require action from consumers of 5.0.x. The most prominent is
the stricter config loading below; the remaining three are narrow.

**Config files that loaded before now throw on unrecognized keys at any depth.**
`sanitizeProjectFileConfig` throws on an unknown top-level key, naming the key
and its live replacement where one exists (`analyzerConfig` → `analyzerConfigs`);
`validateAnalyzerConfigs` descends every `analyzerConfigs` key against the
runtime defaults and rejects a key absent at its path by full dotted location,
naming its live equivalent (`solid.classMethodThreshold` →
`solid.classMethodsThreshold`, `solid.interfaceMemberThreshold` →
`solid.maxInterfaceMembers`, `data-access.performanceThresholds.maxJoins` →
`data-access.performanceThresholds.joinedTableCount`), and a phantom namespace
(`component`, `security`) is rejected outright. *What a consumer must do:* a
`.codeauditor.json` that silently loaded under 5.0.x may now fail the audit —
rename or remove each key the error names, using the replacement it suggests.

**`getAvailableAnalyzers()` is removed from the public API.** The function, its
default-export entry, and its test pin are deleted (`src/index.ts`). Analyzer
selection no longer asks which analyzers exist; the analyzer list is derived
from the runtime config namespaces, and the MCP `config.get` / `config.set` /
`config.reset` tools validate `analyzerName` against that set (a phantom
namespace is rejected, not persisted). *What a consumer must do:* drop the
import and any call — there is no replacement export.

**Around twenty-five config keys are removed — every key declared in a type and
given a default but never read at runtime.** A user who set one previously got
silence; it is gone. Removed with no replacement: the top-level `outputFormats`,
`failOnCritical`, `showProgress`, `parallel`; the severity-gate thresholds
`maxSevere`, `maxCritical`, `maxHigh`, `maxWarnings`, `maxDuplication` (with
`maxComplexity` moving to `analyzerConfigs.solid.maxMethodComplexity`, and
`minHealthScore` surviving); SOLID `maxImportsPerFile`, `maxComplexity`,
`maxClassComplexity`; DRY `divergence.minPairSimilarity`; data-access
`databasePatterns`, `performanceThresholds.{maxJoins, warnOnSelectStar,
complexQueryCount, unfilteredQueryCount}`, `checkOrgFilters`,
`tablePatterns.queryBuilder`, `securityPatterns.sqlInjectionRisks`; schema
`detectUnusedTables`, `allowAdditionalProperties` (with `validatorPackageList`
moving to `analyzerConfigs.crossDomain.validatorBypass.validatorPackageList`);
react `detectFunctionalComponents`, `detectClassComponents`,
`detectMemoComponents`, `preventDirectDOMAccess`. The env tunable
`CODE_AUDIT_RULE_TIMING` is renamed `CODE_AUDITOR_RULE_TIMING` (no alias), and
the `loadFromEnvironment` / `environmentPrefix` mapping mechanism is deleted.
*What a consumer must do:* remove any of these keys from `.codeauditor.json` and
rename the env var — combined with the strict-throw change, a leftover key now
names itself at load instead of being silently ignored.

**The colour metric moved to CIEDE2000 (ΔE00), changing which findings a user
sees.** `styles/value-drift` now clusters with `ciede2000` (ΔE00) instead of
ΔE76, and the `styles.colorDeltaE` threshold re-derives from 2.5 to 1.0 (the
CIEDE2000 just-noticeable difference, Sharma–Wu–Dalal 2005); the ΔE76 value does
not transfer. Value-drift findings move 3 → 1 (recall-protocol only). *What a
consumer must do:* if you tuned `styles.colorDeltaE` or relied on value-drift
findings, re-derive against ΔE00 — a threshold chosen for ΔE76 means something
different now, and near-identical pairs that fired at ΔE76 may clear (or the
reverse).

### The code-index database now keys on project identity, not the working directory

The index database path was derived from `process.cwd()`, so a single project
audited from two different directories (a repo root and a nested folder, or a
symlinked path and its real path) produced two separate databases, and each new
invocation directory created yet another. The path now derives from the project's
own identity — its git root, `package.json`, or `go.mod` directory — so every
invocation inside one project lands on the same database.

**Earlier 5.0.x versions keyed on the working directory, and those databases are
still on disk under your OS cache directory.** Upgrading stops the growth but does
not remove what accumulated. They are a cache, never source data, so any stale
per-directory databases can be deleted safely. The directory is:

- macOS: `~/Library/Caches/code-auditor/projects/<hash>/index.db`
- Linux: `$XDG_CACHE_HOME/code-auditor/projects/<hash>/index.db` (or `~/.cache/code-auditor/...`)
- Windows: `%LOCALAPPDATA%\code-auditor\Cache\projects\<hash>\index.db`

(`<hash>` is the first 16 hex characters of `sha256` of the real project root;
the stale 5.0.x entries use the same directory but hashed the working directory.)

### `changed` reports an uncomputable diff instead of a false clean

`code-audit changed` against an index with no baseline — an empty `functions`
table, whether the index was never built or was discarded after corruption —
used to diff against nothing and report "nothing changed" (zero findings). The
empty diff and the no-baseline case are now distinguished at the source:
`detectModifiedFiles` returns `undefined` for "no baseline" and `[]` only for
"baseline present, nothing modified". A `changed` run in that state now reports
that it cannot determine what changed and names why (no index yet, or the index
was discarded), rather than a clean result. The corrupt-recovery path also now
logs one line stating the database was corrupt and rebuilt.

### `hardcoded-secret` reports on evidence, not suppression

The hardcoded-secret rule carried a set of suppression filters — a minimum value
length, a placeholder-word list, email/URL/camelCase shape tests, and a
test/fixture file skip — each of which made a finding vanish without establishing
anything about the site. A real credential in a test file, or a short token, or
an email-shaped secret was silently passed. Those filters are removed: a
candidate is now a secret on positive evidence only (a known token prefix, or
character entropy — a digit, an uppercase letter, or a hard symbol). The result
is more `hardcoded-secret` findings in exactly the places the old filters hid
them (predominantly test/fixture files and short placeholder-adjacent values).

### Verification fails closed instead of reporting green

Three corpus-comparison gates returned exit 0 having measured nothing when their
corpus directory was absent — a green result from a check that did not run. They
now fail closed (exit 2, naming the missing corpus), and four history-asserting
comparisons (a stored expected count, a stored pair list, a stored gap count, a
stored case list) are retired in favour of tests that assert the detectors
reject the pinned corpus sites directly. A check that was not run is reported as
not run.

### The hook log gets a reader

The PostToolUse and SessionStart hooks have written status records to `hook.log`
since 5.0.1, but nothing read them — a hook that stopped enqueueing (e.g.
`CLAUDE_PLUGIN_ROOT` unset) was invisible to the explicit audit, the exact
silent-disable the 4.1.0 guard was removed to escape. A write-only log is the
same silent disable with extra steps.

Both the CLI `audit` command and the MCP `audit.run` tool now read that log and,
when a hook-not-running condition is live, report a top-level notice that the
hook is not enqueueing and cached findings may be stale. The notice appears when
the newest `HOOK NOT RUNNING` record is newer than the newest `HOOK RAN` record
(or no `HOOK RAN` record exists), and it clears when a `HOOK RAN` record is
written at least as new as the condition — every hook script writes `HOOK RAN` on
a completed run (hook-audit.sh and hook-self-audit.sh on exit 0 or 2;
hook-warm.sh and hook-drift-check.sh on every path, since they never exit
non-zero), so a recovered hook resolves its own condition. The read is fail-open —
an absent, unreadable, or malformed log yields no notice and never changes the
audit exit code.

### Keyframe percentages no longer pollute the defined-class catalog

Every writer of the defined-class catalog scraped class names from a
declaration's selector context with `/\.([a-zA-Z0-9_-]+)/g`, which admitted a
keyframe percentage (`15.8%` → `8`) or a decimal attribute selector
(`[data-ratio="1.5"]` → `5`) as a class name — a class name can never start with
a digit. The catalog now derives from one shared harvest: CSS/SCSS use the
parser's class-selector walk, markup parses each embedded `<style>` block body
with the CSS parser (`harvestMarkupStyleClasses`), and TS/JS source parses each
CSS-in-JS template body with the same parser (`harvestCssInJsStyleClasses`).
Keyframes are excluded parser-structurally on all three paths — the parser's
`class_name`-under-`class_selector` walk never sees a keyframe's `from`/`to`/
percentage selectors. `isKeyframeVariant` survives only on the migration
backfill, which replays legacy `style_declarations` rows. The retired regex no
longer appears anywhere in `src/`. On recall-protocol this drops catalog
pollution from 2 (`5`/`8`) to 0 with `styles/undefined-class` unchanged.

### Anonymous telemetry opt-in is offered exactly once

The opt-in for anonymous dismissal feedback now records *whether a decision has
been made*, separately from what that decision is. `telemetry status` (and the
mirroring MCP tool) returns a new `decided` flag — false only until the user has
run `telemetry enable` or `telemetry disable`. The installer prints a one-line
nudge after a real install when `decided` is false, and the `code-auditor` SKILL
instructs the agent to surface the privacy facts and ask once, then run
`enable`/`disable` to record the choice. A user who has already decided is never
asked again.

### `code-audit request-rule` and the rule-request intake

New `request-rule` command submits a rule request (title, symptom, signal, plus a
firing and clean example) to the feedback service's bearer-guarded `/rule-requests`
endpoint, for defects no existing rule flags. The service dedupes by content hash,
caps the body size, and rate-limits per IP and globally.

### Bundled natives and the Go subprocess are gone from the package

The package no longer ships a bundled native binding. `@ast-grep/napi` loads its
binding from the seven per-platform `@ast-grep/napi-*@0.44.1` packages in
`optionalDependencies` — the same packages its `requireNative()` already
resolved — and they are now the only copy. There is no download step, no
`native-bootstrap`, and no bundled `.node` binary in `dist/`.

The dead Go subprocess path is also removed: the shipped Go binaries, `main.go`,
`go.mod`, and the `analyzer-src/` source (deleted in Spec 68 §11) are gone from
the package. Go analysis is unchanged — it runs through the TypeScript
`GoAdapter` — and compiled tests are excluded from `dist` so no `src/__tests__`
artifacts ship.

## [5.0.2]

### The plugin hooks self-locate — no `CLAUDE_PLUGIN_ROOT` env dependency

The PostToolUse and SessionStart hooks read the plugin root from the
`CLAUDE_PLUGIN_ROOT` environment variable, which the host does not guarantee, and
an unset value made them bail. The hooks now derive the root from their own
location — the grand-parent of `scripts/hook-common.sh` — so an unset or wrong
`CLAUDE_PLUGIN_ROOT` is a non-event. The variable is honored only as a validated
override: it must point at a plugin that actually contains
`scripts/hook-common.sh`, so a stale value cannot redirect or disable a hook. The
inline `${CLAUDE_PLUGIN_ROOT}` in `hooks.json` is Claude Code's load-time
substitution, not an environment read, so it is unchanged. The build now fails if
that layout invariant breaks — a moved or renamed `scripts/` would otherwise ship
a hook that cannot find itself — and the resolution is verified against a real
install.

### One constructor derives the whole resolution environment

The inputs that resolve imports, receivers, and SQL — tsconfig aliases, package
entry points, declared type packages, the detected SQL dialect, and the
virtual-module list — were derived twice: once in `auditRunner`, and again,
piecemeal, in each measurement script. A script that forgot a field measured a
thinner environment than the runner ships. `buildResolutionEnvironment(root)`
now derives the complete set from a project root once, and both the runner and
every measurement script consume it.

### Data-access receiver resolution

- Ambient interface-field receivers now resolve when SQL fails to parse, instead
  of falling back to a name-only guess.
- The evidence gate admits query-shaped receivers, and declared non-DB packages
  are proven `not-handle` rather than left `unproven`.

### Reporting, daemon, and distribution

- Reporting headlines the unproven-site and held-out coverage counts.
- The daemon guards its entry point by realpath so the npm `.bin` symlink boots
  it correctly.
- The server declares a remote streamable-http endpoint; the package description
  is shortened to the registry's 100-character limit and synced, with expanded
  keywords and a glama ownership manifest.

## [5.0.1]

### The hook is silent — never stderr, never a blocking exit

The PostToolUse hook could write warnings to stderr and exit non-zero, which
the host treats as a block on the edit itself. It now writes every diagnostic —
info, warnings, and failures alike — to `hook.log` and never exits non-zero
except to surface a gating finding (exit 2). The bootstrap guard for an unset
`CLAUDE_PLUGIN_ROOT` no longer prints to stderr and exits 1; it is a silent
no-op (exit 0) like the SessionStart warm hook. A broken install therefore
surfaces in the log, never on the edit.

Resolution also stopped paying a full `--version` round-trip per candidate on
the per-edit hot path: the pinned install is version-guaranteed by its path and
skips the re-check, and `plugin_version` is memoized so the manifest is read
once instead of once per call site.

### The daemon's project root is explicit, never re-derived

The daemon re-derived its root by walking up for a marker file, which could pull
in far more than the directory it was started for. It now uses exactly the path
it was started for, passed explicitly, and refuses to read outside that root.
File discovery also treats a nested git repository as a boundary, recomputing
gitignore so a consumer's repo stops swallowing the surrounding tree.

### A stale `dist` fails the chain — no gate is skipped

`verify:close` was a single `&&` conjunction, so the first failing gate aborted
the run and silently skipped every gate after it. It now runs every gate and
reports the full set, so a stale `dist/cli.js` fails loudly through
`verify:dist-fresh` without concealing a downstream failure behind a skip.

## [5.0.0]

About a third of the non-documentation findings the tool emitted on its own
validation corpora turned out to be the tool's own precision defects rather
than real signals — and the first triage of those defects was wrong about ten
of them. The Spec 69 fix pass rebuilt the affected firing conditions (extractor
consumers, cross-file receiver resolution, name-fallback deletion, algorithm
placement) and re-measured every corpus; the before/after counts and the
per-fix attribution are in `specs/spec69-fixes-corpus-effect.md`.

### SQL is now a parsed format, not a regex (`node-sql-parser`)

**SQL text was extracted and classified by regex alone; it is now parsed with
`node-sql-parser` (5.4.0), a new runtime dependency.** `parseSql(text, dialect)`
(`src/languages/sql/sqlAst.ts`) normalizes positional params, template
substitutions, statement splitting, and transaction control, then parses each
statement to an AST under the corpus's dialect. The grammar is CommonJS and
synchronous, so the parse runs inline in the phase pipeline with no new async
boundary. The regex residue the grammar did not absorb is enumerated in
`specs/rule-evidence-audit.md` (next section), not silently retained.

### `Dialect` narrowed — `sqlserver` and `oracle` removed

**The SQL dialect enum previously accepted `sqlserver` and `oracle`; both are
removed.** `Dialect` is now `'postgresql' | 'mysql' | 'sqlite'` only, and
`normalizeDialect('sqlserver')` / `normalizeDialect('oracle')` return `null`
(`discoveryQueries.ts:23`, `:200`; pinned by `discoveryQueries.spec.ts:37-38`).
A caller naming an unsupported dialect gets a null (and the
`cannot-fire`/`notApplicable` disposition), not a silently-wrong parse.

### 62 approximations, classified

**Every place a rule's truth rests on a regex over raw text or a
hand-enumerated name — rather than a relation over located facts — is now
enumerated.** `specs/rule-evidence-audit.md` classifies the full residue into
Section A (17 source-region patterns) and Section B (45 name/suffix/receiver
lists): 62 approximations total, each with its owning module, the pattern or
list, the region scanned, and the rule(s) it decides. The count replaces the
earlier under-count of 28 lists, which had omitted the concern-classifier and
security-vocabulary rows.

### 4.x baselines detected as incompatible

**A baseline written by 4.x is detected and reported as incompatible, never
silently matched.** `loadBaseline` rejects a baseline whose `schemaVersion` is
≤ 3 (the 4.x format) and reports the regeneration command
(`src/baseline.ts:76-87`), so a 4.x baseline cannot silently absorb a
regression measured at a lower precision. Pinned by `baseline.test.ts:198-201`.

### `CodeIndexDB` is decomposed into per-concern modules (breaking API change)

**`CodeIndexDB` no longer exposes its 67 storage methods directly.** The inline
methods — register/search, graph, coverage, schema, whitelist, audit results,
analyzer config, code maps, project tasks, conventions, meta, provenance,
inferred receivers, and raw SQL — all lived on the one class, which pushed
`solid/class-size` over both thresholds. They now live on public per-concern
fields, so call sites change from `db.<method>(…)` to `db.<field>.<method>(…)`.

- `db.functionIndex` — `registerFunction`, `registerFunctions`, `findDefinition`,
  `getAllFunctions`, `getFunctionCount`, `getStats`
- `db.search` — `searchFunctions`
- `db.graph` — `updateDependencyGraph`, `getTransitiveDependencies`,
  `getTransitiveCallers`, `detectCircularDependencies`, `calculateDependencyDepths`,
  `getGraphStats`
- `db.coverage` — `clearCoverageData`, `importCoverageData`, `getCoverageByBasis`,
  `getCoverageByRiskDecile`, `getUntestedTopDecile`, `isCoverageStale`
- `db.meta` — `getMeta`, `setMeta`
- `db.provenance` — `getFileProvenance`, `storeFileProvenance`
- `db.inferredReceivers` — `getInferredReceivers`, `storeInferredReceivers`
- `db.schema` — `getSchema`, `getAllSchemas`, `storeSchema`, `deleteSchema`,
  `getSchemaStats`, `recordSchemaUsage`, `getSchemaUsage`, `clearSchemaUsageForFile`,
  `findFunctionsUsingTable`
- `db.whitelist` — `isWhitelisted`, `getWhitelist`, `addWhitelistEntry`,
  `updateWhitelistStatus`, `detectWhitelistCandidates`
- `db.auditResults` — `getAuditResults`, `getMostRecentAuditResults`,
  `storeAuditResults`
- `db.analyzerConfig` — `getAllAnalyzerConfigs`, `getAnalyzerConfig`,
  `storeAnalyzerConfig`, `deleteAnalyzerConfig`, `resetAnalyzerConfigs`
- `db.codeMap` — `listCodeMapSections`, `getCodeMapSection`, `storeCodeMapSection`,
  `clearOldCodeMaps`, `deleteCodeMap`
- `db.projectTasks` — `createProjectTask`, `getProjectTask`, `listProjectTasks`,
  `listProjectTasksTree`, `listActionableProjectTasks`, `updateProjectTask`,
  `completeProjectTask`, `deleteProjectTask`, `hasOpenTaskByFingerprint`
- `db.conventions` — `mineAllConventions`
- `db.rawSql` — `query`, `count`, `run`, `exec`, `tableHasRows`

Five of those — `query`, `count`, `tableHasRows`, `run`, `exec` — plus `getMeta`
and `getUntestedTopDecile` are also composed into a new read-only `db.indexHandle`
field (with `rawDb`), the analyzer facade that replaces passing the whole
`CodeIndexDB` to analyzers as an `IndexHandle`.

**`functionIndex` is now a public field.** The function-index store — whose
`functionToRow` / `rowToFunction` helpers were private to `CodeIndexDB`, and which
surfaced during the decomposition under an underscore-private `_functionIndex` —
is the public `db.functionIndex` field, so `db.functionIndex.functionToRow(…)` is a
supported access path.

**`searchWithSchemaContext` drops its dead first argument.** The method's first
parameter (`query: string`) was never read — the body called `searchFunctions`
with `options` alone — so it is removed. The signature is now
`searchWithSchemaContext(options?)`.

### Removed config key: `dbCallMethods`

**`schema.dbCallMethods` / `data-access.dbCallMethods` was a dead config knob —
declared, defaulted, and threaded through the pipeline into `buildProvenanceContext`,
which never read it.** DB-call detection hardcodes `DB_CALL_METHODS` (the single
method set in `provenance.ts`), so the key had no effect on which calls were
treated as DB calls. It is removed from the config types, the defaults, and the
threading; a `.codeauditor.json` that still sets it is now a no-op.

### Legacy receiver-resolution path deleted — the phase model is the sole surface (Spec 70)

**The Spec 69 §10 S5a legacy receiver-resolution enumerator (`collectUnprovenQueryReceivers`,
fed by `resolveCorpusReceivers`) folded each query-shaped call site independently, so
a handle verdict proven at one site never reached sibling sites sharing the same
root.** `db.prepare('SELECT …').bind(x).first()` is several sites on one root `db`:
`db.prepare('SELECT …')` proves `db` a handle via its SQL argument, but `db.first()` /
`db.all()` carry no SQL, so their root stayed `unproven` — the largest `db`-rooted
unproven population in the product, list-free. The phase model fixed this with the
Spec 70 R3 propagation step (`applyR3FromSites`); the enumerator never did. Rather than
mirror the fix into a second resolver, the legacy path is deleted: `resolveCorpusReceivers`,
`collectUnprovenQueryReceivers`, their seven measurement scripts, and their parity tests
are removed, leaving `runPhaseModel` → `computeReceiverProvenance` / `classifyBuildProvenance`
as the sole receiver-resolution surface. The file-level R3 path (`applySqlArgumentInference`
in `provenance.ts`) is unchanged.

Six-corpus `db`-rooted unproven on the phase path:

| corpus | db-rooted unproven |
|---|---|
| blitz | 101 |
| knex | 14 |
| recall-protocol | 21 |
| hhra-org | 5 |
| endless-guessing | 0 |
| primer-css | 0 |
| **total** | **141** |

### LokiJS sniff no longer reads the whole index into memory

**Every `CodeIndexDB.initialize()` in every 4.x release read the entire index
file into memory as a UTF-8 string just to decide whether it was a legacy
LokiJS file to migrate.** `migrateFromLokiJS` ran `readFileSync(dbPath, 'utf-8')`
up front, then checked the first bytes for the LokiJS `{"filename":` prefix — a
full-file read whose only purpose was a format sniff, on a path that
almost always answers "not LokiJS" (the file is already SQLite). The cost scaled
with index size: ~55 ms CPU and ~19.7 MB slurped into memory (roughly double that
as a JS UTF-16 string) per process start on a 19.7 MB index, and it grew with the
project.

**The fix reads a 64 KiB header instead** (`openSync`/`readSync` of the leading
`LOKIJS_SNIFF_BYTES`), which is enough to distinguish a LokiJS JSON export (whose
`{"filename":` key sits at the very top) from a SQLite binary. The sniff matches
only that prefix — deliberately *not* a `"collections":` substring, which a real
SQLite index can legitimately contain inside a stored function body and which
would false-positive the migration into firing on a healthy 4.x index. The
full-file read now runs only when the sniff has already confirmed the file *is*
LokiJS and a migration is actually about to happen — ~2 ms CPU, and no index-sized
allocation on the common path. The prefix-only classification (`isLokiJSHeader`)
and the upgrade path itself are pinned by `upgrade-path.spec.ts` against a real
4.1.1-written SQLite index and a genuine `lokijs@1.5.12` export, so the
"read, not rebuilt" transition is tested on the one surface a clean-install gate
cannot exercise.

### `changed` against a live daemon no longer crashes on a missing summary

**The `changed` daemon fast-path returned a `result` with no `summary`, so
`result.summary.dismissed` threw a `TypeError` on every `.ts` edit run against a
ready daemon — an exit-1, which by the hook contract is a broken hook.** The
fast-path had been built to serve diagnostics back without a summary, and nothing
exercised the assembled object end to end, so the crash sat in the hook's primary
path undetected.

**The fix derives a real summary from the served diagnostics** (severity/rule/
analyzer rollups, measured `dismissed`, with the non-derivable fields omitted) and
guards the dismissed read (`result.summary?.dismissed ?? 0`) so a summary-less
result can never throw again. The gap that let the crash through — no gate ran the
shipped commands against a live daemon — is closed by the **14th release gate**,
`verify:daemon-smoke`: it starts a daemon against a fixture project and runs every
command the hook and skill invoke (`changed --json`, `changed` plain, `audit`, …),
asserting exit codes and that a real summary comes back.

### `verify:close` no longer short-circuits on the first failing gate

**`verify:close` was a single `&&` conjunction of thirteen gates, and a `&&`
chain stops at the first non-zero exit.** The first gate to fail aborted the run
and every gate *after* it was silently skipped — a gate "passed" by not running.
This is the recurring failure shape the project already documents twice (the
broken-compiler-that-sat-green in 4.0.1, and the stale-`missing-org-filter` false
clean in 4.1.0). It bit a third time here: `verify:dist-fresh` has failed since
the Spec 69 R1/R2 commits (a stale `dist/cli.js`), so `verify:oracle-shortfalls` —
which pins the Spec 69 completeness residuals — had not actually run in that
window, and its baseline drift sat concealed behind a `verify:dist-fresh` failure
for seven consecutive passes of the chain.

**The fix is a run-all runner, not another reorder.** `verify:close` now runs
`scripts/verify-close.mjs`, which executes every gate, records every outcome, and
prints a full PASS/FAIL/SKIP summary before deciding the exit code — so no gate
is ever skipped by an earlier failure. The one remaining skip is deliberate and
loud: the gates that consume `dist/cli.js` (`test`, `test:integration`,
`verify:gate-budget`, `verify:self`, `verify:dist`) are `SKIPPED (dist stale)`
when `verify:dist-fresh` fails, because running them would validate a compiled
CLI that is not the source — the exact trap `verify:dist-fresh` exists to catch.
The drift gates (`bench`, `verify:recall-value-drift`,
`verify:extraction-completeness`, `verify:oracle-shortfalls`) are `tsx` over
`src/` and do not depend on dist, so they always run and surface their drift
alongside the dist failure. The planner is pinned by
`gate-liveness.test.ts` (a stale dist skips only the dist-consuming set and still
runs every drift gate), the same machine form as Spec 62 R9.

### Known issue — `verify:gate-budget` passes with a thin, flaky margin

**`verify:gate-budget` is green on the 5.0.0 tree but not clean.** The warm-gate
CPU time sits at 344 ms and 352 ms inside the `verify:close` chain, 348–383 ms
standalone, with a tail out to 419 ms against the 400 ms budget. That margin is
thin enough to flip on a cold cache or a one-off slow rule, so it is recorded
here as a known issue rather than as a settled green. The durable fix is the
double-parse collapse — the warm gate currently parses each file three times
(`detectChangedFunctions` for the content-hash diff, the legacy pipeline's
always-on index-population visitors, and the phase model's single
`parseOne`). Collapsing those to one parse is the release's outstanding
performance item, tracked against the phase-model migration's remaining
board items (Spec 63 R1–R3, Spec 64 R1–R3/R5–R7, board §6.1/§6.2/§7/§8/§9).

### `text(N)` DDL columns now normalize around the sqlite grammar gap

**`node-sql-parser`'s sqlite grammar rejects `text(N)` column spellings — the
shape Drizzle-sqlite emits for `text` columns — so DDL extraction reported
`cannot-fire` on those tables rather than emitting their tables/columns.**
`text(256)` / `text(2)` failed to parse while `text` and `varchar(255)`
succeeded; the honest `cannot-fire` was correct for an unparseable statement,
but the fix is input normalization, not a regex fallback:
`normalizeSqliteTextLength` rewrites `text(N)` → `varchar(N)` before the parse —
lossless for fact extraction, and it never re-introduces the hand-rolled parser
this release removed.

### Any repo with a Go file silently dropped eleven analyzers

**v2.6.1 through v4.1.1 routed the *whole* repo through the polyglot
orchestrator the moment a single `.go` file was present, and that path ran the
TypeScript/JavaScript half with only four analyzers — `solid`, `dry`,
`documentation`, `data-access` — dropping eleven analyzers' rules and
`metadata.coverage` entirely.** Anyone who audited a mixed-language repo in that
range got a clean-looking report for a fraction of its rules, with no coverage
entry to say so. Re-running after upgrading surfaces findings the earlier run
never looked for.

- Dispatch now keys on the languages present, not on the presence of one
  extension: TypeScript/JavaScript go through the full analyzer pipeline, Go
  through the Go subprocess, and the two merge into one `AuditResult` whose
  `metadata.coverage` accounts for every registry rule (Spec 66).
- The `.go`-keyed routing shipped in v2.6.1 on the MCP audit surface and was
  consolidated onto the CLI in v3.5.0; both carried the four-analyzer trim until
  this fix.
- A language group with no registered analyzer reads `notApplicable` in coverage
  instead of silently analyzing nothing.
- A mixed TS/Go corpus fixture pins the merged result end to end.

### value-drift stops flagging length sprawl

**`styles/value-drift` reported exact-value drift on any unit-bearing length —
`width`/`font-size`/`margin`/`padding`/`gap` — as "rare drift", flagging a design
system's legitimate scale as defects.** On the validation corpora that was 1,057
false findings (recall 653, primer-css 397, hhra-org 5, blitz 2). value-drift now
checks colors only; length-valued properties belong to `off-scale`, which judges
them against the project's *declared* scale and reads `notApplicable` (with a
reason that names the fix) when the project declares none. `detectExactValueDrift`
was deleted.

- `detectValueDrift` routes color properties to `detectColorDrift`; non-color
  properties are left alone rather than histogrammed as exact-value drift.
- `styles/off-scale` no longer guesses a scale when a project declares none —
  it reports `notApplicable` with "no design tokens found; declare a scale and
  this rule can check it".
- `parameter-documentation`/`return-documentation` (opt-in strict mode) now read
  as a named `off-by-default` coverage state, distinct from a rule the user
  disabled, so a "ships off" rule is no longer mistaken for a broken one.

### value-drift reworks its drift predicate to real ΔE76

**`styles/value-drift` flagged *rare* colors, not *drifted* ones.** Its predicate
was scarcity — a color used once (share < `outlierMaxShare`) fired regardless of
whether it was near another color — and its `colorDeltaE` threshold was Euclidean
RGB distance mislabeled "CIE76", so only *exact* matches ever clustered. Two
near-identical colors used rarely never flagged as drift. Spec 67 reworks the rule
around its name:

- `deltaE` is now real CIELAB ΔE76 (sRGB → linear → XYZ(D65) → Lab), so the
  `colorDeltaE` key (re-pinned to 2.5) means what it says.
- The predicate is pairwise: distinct color values cluster by single-linkage at
  ΔE76 < 2.5, and each non-canonical member of a ≥2-value cluster gets one finding
  naming the most-used canonical. Scarcity plays no part — `outlierMaxShare` and
  `modeMinCount` are gone.
- `minCorpus` is dropped from the drift predicate; `off-scale`'s usage floor is
  renamed to the named key `offScaleMinDeclarations` (default 20, unchanged).
- Color keywords (`transparent`, `currentColor`, `inherit`, `initial`, `unset`,
  `none`) no longer parse as colors, so `transparent → [0,0,0]` can no longer make
  a keyword the dominant color against which every real color is flagged.
- On recall-protocol this cut the 27 scarcity findings to 3 — all three genuine
  near-identical pairs (ΔE 1.06/1.59/1.82) — and the bench fixture now pins the
  boundary with two computed ΔE76 pairs (`#4e5568`↔`#4a5568` = 1.505 fires;
  `#535568`↔`#4a5568` = 3.446 does not).

## [4.1.1] — 2026-09-23

### Report writes stop destroying files

**4.1.0 and earlier overwrote `audit-report.json` in the audited project's root
without asking; 4.1.1 writes to stdout unless `-o` is passed and refuses to
clobber.** Anyone who ran a formatted audit in a repo with that filename should
check their history.

- `audit --format` no longer defaults its output path to `process.cwd()`: with no
  `-o` it writes the report to stdout, and with `-o` it refuses to overwrite an
  existing `audit-report.{ext}` unless `--overwrite` is passed.
- `map -o <file>` gets the same guard — it no longer silently clobbers an
  existing file.
- A file-config-supplied `outputDirectory`/`outputDir` is refused outright
  (`output-directory-refused`) rather than clamped into the project tree.
- `outputFormats`/`outputDirectory` removed from the defaults and `print-config`
  — they were advertised but never consumed for writes.
- The MCP dev log (`mcp-server.log`) no longer keys off `NODE_ENV`/`DEBUG` (a
  consumer dev shell could trip it) and no longer lands in `process.cwd()`; it
  is opt-in via `--dev` and routed to the OS cache.
- Consent flag unified: `--overwrite` is the spelling across `audit`, `map`, and
  `generate-config` (`--force`/`--yes` remain as aliases).

### Cross-file duplicate detection never worked — the dead load is gone

Cross-file `dry/duplicate` detection was advertised as a "problems only visible
between files" feature, but it **never fired**: the index stored the
`statement_block` text while the DRY analyzer hashed the full function node, so
the comparison could not match. The only thing the comparison ever did was load
every function body into memory on every single-file `changed` run —
O(whole-project) per save, for zero findings. The load is deleted (no schema
change, no migration, no `dry_hash` column); `dry/duplicate` remains, and remains
correct, as a **within-file** rule. A structural guard now asserts the scoped
path issues no whole-table `functions` read, so the load can't quietly return.

## [4.1.0] — 2026-09-23

### Severity becomes a three-tier urgency ladder, not a permission knob

The `warning`/`suggestion` vocabulary that leaked from the old linter semantics
is gone. Every finding is now `critical`, `severe`, or `high` — three defect
tiers with nothing below `high` — and the agent gate blocks **all three**. The
old per-rule severity knobs (`gateSeverities`, `DEFAULT_BLOCKING_SEVERITIES`,
`severityOverrides`, and path-profile severity capping) are deleted: a team that
disagrees with a level scopes the finding out of the gate (`excludeFromGate`) or
edits the rule, it never re-labels severity.

- **102 live severity rules** re-assigned on the urgency axis — 11 `critical`, 37
  `severe`, 54 `high` — one row per rule with rationale in
  `specs/severity-assignment-ledger.md`, plus 4 off-ladder diagnostics.
- `--fail-on` and `excludeFromGate` remain — they are *scope* controls, not level
  controls.
- Stale `warning`/`suggestion` literals swept from the shipped configs, README,
  CONTRIBUTING, and the 78 corpus `expected.json` fixtures; a new
  `examplesValidate.spec.ts` loads every shipped example through `loadConfig`, so
  a stale value regresses to a red test rather than silently shipping.

### Ten rules that could never fire are removed, not kept as standing no-ops

A rule with no reachable emission site is a finding about the analyzer, not a
rule to assign severity to. Six `api-contract` rules, the schema `file-error`,
and three schema-validator aliases (`field-mismatch`, `constraint-mismatch`,
`version-mismatch`) had exactly that shape — a legacy alias or a predicate
reading a field no extractor ever populated — so they were deleted outright
(registry entry, emitter, and ledger row). The ten IDs are tombstoned in
`ruleAliases.ts` so a stale reference reports *why* each was removed. The
`cannot-fire` class drops 10 → 0; `APIContractAnalyzer` is now a no-op returning
`[]`, pending real endpoint/call extraction.

### `missing-org-filter` fires where it should: hhra-org 0 → 9

The rule was *applicable* on a DDL-declared multi-tenant corpus (hhra-org) yet
*fired zero findings* — a false `clean` on a real tenant-isolation leak. Firing
and applicability had drifted to two different tenancy predicates. Both now
derive from a single `buildOrgFilterTierSet`, and the rule moved to Stage 4,
where the DDL-discovered tenant columns live. hhra-org now reports 9
`missing-org-filter` findings (was 0), and the exact `organization_id = $n`
positional shape is pinned in a fixture so the long-form column case can't go
vacuous again. Severity stays `critical` — no provenance tier (recorded, not
assumed).

### `unescaped-html-interpolation` stops trusting what a string *looks* like

The rule used to fire on any template literal whose text contained an HTML tag —
which flagged a react-analyzer violation *message* as stored XSS and missed 8
real sinks. It now computes flow: `computeHtmlSinkTemplates` backward-propagates
from genuine HTML sinks to find which template values actually reach one. The
sink set is completed to include `setHTMLUnsafe`, Vue `v-html`, the jQuery/Hono
`.html(x)` setter, and React `dangerouslySetInnerHTML`. The old text trigger's 77
false positives across corpora are gone; the one real delta is `endless-guessing`
0 → 3 (a Hono `c.html(…)` sink).

### The self-audit gate actually enforces all three tiers now

`verify:self`'s blocking predicate had drifted to `critical | severe` — a
two-tier narrowing that let `high` findings through the ratchet (itself a second
bug on top of the earlier `'warning'` fix). It now matches `BLOCKING_SEVERITIES`
(`critical | severe | high`). Re-running surfaced 7 in-scope findings, resolved
as 4 fixes (including splitting `computeHtmlSinkTemplates`' fused visitor into
three single-purpose phases) and 3 correct-by-design `(file, rule)` scoped
exemptions with written rationale — excluded *by scope*, never by re-labelling
severity. The exemptions are now also self-policing: `verify:self` fails on any
exemption whose `(file, rule)` pair no longer fires, so a suppression can't
outlive the finding it suppressed (the `SKIP_RULES` failure mode).

### Gate-liveness tests (Spec 62 R9)

A gate that "passes" because it checks nothing is the same defect shape as
`missing-org-filter` — a clean result from a check that isn't there. New
`gate-liveness.test.ts` proves each gate's failure branch is live: `verify:self`'s
predicate (extracted to `verify-self-core.mjs`), `verify:disk-space`,
`verify:gate-budget`, and `assert_compatible` each exit non-zero against their
own trigger, so a gate can no longer silently pass by checking nothing.

### Registry ↔ ledger reconciliation

The rule registry and the authenticity/severity ledgers are now reconciled
bidirectionally — registry ids with no ledger row, ledger rows with no registry
id, and the two unregistered-live emit sites are pinned by a membership test so
the two books can't drift apart.

### Release-rail changes

- **`bench` removed from `verify:close`** — it is a measurement, not a gate. The
  close gate is now `verify:disk-space && verify:types && verify:dist-fresh &&
  test && test:integration && verify:gate-budget && verify:clean-install &&
  verify:dist && verify:self`.
- `verify:gate-budget` and `verify:disk-space` gained env overrides
  (`VERIFY_GATE_BUDGET_MS`, `VERIFY_MIN_FREE_BYTES`) so their failure branches are
  testable without a genuinely slow rule or a genuinely full disk.

## [4.0.4] — 2026-09-20

### Go analysis now works everywhere, not just Intel Macs

Go analysis silently returned zero findings on every platform but Intel Macs.
The shipped Go analyzer was a single `darwin/amd64` binary, so Apple Silicon,
Linux, and Windows (including all Linux/Windows CI) skipped Go entirely and
reported a clean tree. That silent-skip is fixed:

- **Per-platform binaries** — five static `CGO_ENABLED=0` binaries ship in the
  package (`analyzer-darwin-arm64`, `analyzer-darwin-amd64`,
  `analyzer-linux-amd64`, `analyzer-linux-arm64`, `analyzer-windows-amd64.exe`),
  cross-compiled from one machine. The runtime picks the binary from **Node's**
  platform/arch (Node spawns the process), not the Go toolchain's — a subtlety
  that matters under Rosetta, where `go env` reports `amd64` while Node reports
  `arm64`.
- **Cache-dir rebuild fallback** — when no native binary is present, the
  analyzer now builds into the OS cache dir (`~/Library/Caches/code-auditor`,
  `~/.cache/code-auditor`, `%LOCALAPPDATA%\code-auditor`) instead of writing into
  the read-only shipped tree and overwriting the artifact.
- **Silent failure now says so** — a missing toolchain, wrong-arch binary, or
  failed build surfaces as a named `Skipped analyzers` diagnostic in the text
  CLI (`go-toolchain-missing`, `go-analyzer-wrong-arch`,
  `go-analyzer-build-failed`) instead of a silent zero.
- **Guard 8** now asserts all five shipped binaries are present *and* that the
  running platform's binary executes — a build where one cross-compile failed
  can no longer pass on one machine and ship broken for another.

## [4.0.3] — 2026-09-20

### SQL injection: parameterized-query false positives fixed

Two parameterized-query idioms were misread as `sql-injection-risk` at every
prior count. The safety analysis now proves them safe instead of flagging them:

- **Placeholder list** — `filePaths.map(() => '?').join(', ')` is a constant
  list of `?` placeholders regardless of the source array's contents; the values
  are bound out-of-band, so the interpolated text is never raw data.
- **Literal clause template** — `['run_id = ?', 'rule = ?'].join(' AND ')` is a
  join over literal `col = ?` fragments with values bound out-of-band. A new
  `isSafeJoin` proves the receiver and every `.push()`ed element are safe, so a
  `.push(userInput)` before the join is still flagged.

The two patterns were clearing real findings in `codeIndexDB`, `blastRadius`,
and `ledger`. Both are now correctly recognized as safe; the remaining
`sql-injection-risk` findings are genuine dynamic SQL (table/column identifier
interpolation, escaped name lists, reassigned `let` clauses) rather than
parameterized queries. Guard coverage is pinned by new fixtures
(`placeholder-list.ts`, `clause-template.ts`) asserting exact zero counts.

This also fixed a latent scope-resolution bug: `findEnclosingScope` fell back to
file-level first-match when a wrapped node was detached from its parent chain,
so `const where: string[] = [...]` in one function could resolve against a
different function's `let where` of the same name. The enclosing scope is now
resolved through the raw parent chain.

### SARIF: version-control provenance and schema validity

SARIF 2.1.0 output now carries GitHub Code Scanning metadata and emits only
schema-valid fields:

- `versionControlProvenance` (`repositoryUri` + `revisionId`) is read
  best-effort from the project's git remote and HEAD, so uploaded alerts are
  tied to a commit.
- `automationDetails.id` is set to `<tool>/<version>`, giving this tool's
  uploads a distinct analysis category alongside CodeQL and others.
- Suggestions are emitted as `properties.resolution` (and a `help` string per
  rule) instead of a bare `fixes` array — a SARIF fix requires `artifactChanges`,
  which this tool does not produce, so the old output was schema-invalid.
- `startColumn` is omitted rather than clamped for 0-based/unknown columns
  (SARIF requires a minimum of 1).
- Partial fingerprints are computed from the repo-relative path so GitHub alert
  identity is stable across checkouts and machines.



### Severity vocabulary restored: `advisory` → `high`

The third severity tier is `high` again. A recalibration had renamed it to
`advisory` in code while the severity-assignment ledger stayed on `high`,
letting code and ledger drift apart. Every consumer now sees `high` where it
previously saw `advisory` — in `--json` output, SARIF, the CLI summary, and MCP
tool results. The three non-severity meanings of "advisory" are unchanged: hook
mode (`hookType: 'blocking' | 'advisory' | 'none'`), the non-invariant
"advisory findings" report channel, and consultative "advisory" (= non-fatal).

### Sixteen rules restored from `severe` to `high`

The same recalibration escalated sixteen rules to `severe` that Spec 54 had
deliberately placed at `high`. They return to `high`:

`solid/class-size`, `solid/method-complexity`, `solid/dependency-inversion`,
`interface-size`, `parameter-count`, `function-length`, `function-size`,
`struct-size`, `switch-size`, `dry/duplicate`, `complex-query`,
`unfiltered-query`, `react/performance`, `imports/import-style`, `tight-coupling`,
`hub-nodes`.

### Severity-ledger conformance guard

A new test (`severity-ledger-conformance.test.ts`) asserts, in both directions,
that every emit site's most-severe level matches its severity-assignment-ledger
row — the same drift-guard shape as the SKILL.md check. It fails the build when
code and ledger disagree.

### `loop-query` no longer flags queue consumers

A loop whose body acks/nacks/retries the message it iterates over (`msg.ack()`,
`msg.retry()`, `msg.nack()`, `msg.acknowledge()`, `msg.deleteMessage()`) is a
queue consumer, not a batchable N+1 — batching or joining would break the
retry contract, so the finding is suppressed. Two negative controls pin the
suppression to the lifecycle vocabulary: a plain query-in-loop and an unrelated
member call (`item.markSeen()`) still fire.

### Corpus baselines re-pinned

The six corpus baselines are re-pinned after the rule rework. The earlier
"corpus shrank" reading was wrong — the delta was a tool change (gitignore-aware
discovery, Spec 58), not a change to the corpora themselves.

### Spec 60: reporting metadata — test coverage, size distributions, dead clustering

Reporting-only metadata; no new findings and no rule's count moves:
- test-coverage classification (tested / untested-live / untested-dead) off
  alias-aware file-level import edges, with an entry-point exception;
- size distributions (median/p95/max) for `function-length`, `parameter-count`,
  `complexity`, `class-size`, `interface-size`;
- `unreferenced-module` clusters grouped by basename + sibling-directory
  position.

## [4.0.1] — 2026-09-19

### `unreferenced-module` no longer flags package-manifest entry points

A published library's ESM/types facades — `knex.mjs` and `knex.d.mts` beside
`main: knex.js` — were flagged dead because no in-tree import reaches them; they are
reached only through the package manifest. The dependency-graph analyzer now reads the
root `package.json` (`main`/`module`/`types`/`typings`/`bin`/`exports`) and expands each
declared entry into its sibling facades, so a file reachable only through the manifest
counts as an entry point rather than `unreferenced-module`. This clears the knex false
positive (+2 → 0) without changing anything else.

### TypeScript pinned back to 5.9.2

TypeScript 7.0.2 (the native Go compiler) rejected `moduleResolution: "bundler"`, import
attributes, and current `@types/node` syntax — a build that had been broken since
Release 3.0.0 but sat green because `verify:close` never ran `tsc`. The compiler is
pinned to exact `5.9.2` rather than loosening the tsconfig to satisfy a compiler that
was never a deliberate choice.

### `verify:close` now type-checks

`verify:close` runs `tsc --noEmit` (as `verify:types`) between `verify:disk-space` and
`verify:dist-fresh` — a project that cannot compile no longer reaches the test steps.
This is the gap that let the broken compiler sit green for two months.

## [4.0.0] — 2026-09-18

### Severity model recalibrated: `high` → `advisory` (Spec 54)

The severity scale is three tiers — `critical`, `severe`, `advisory` — where
`advisory` replaces `high`. `advisory` is not the bottom of a defect ladder but a
separate class: the code is correct but does not match a convention (off-scale
spacing, missing JSDoc, dot-import style). Rules were re-tiered across the TypeScript
and Go analyzers so the tier now means something: `critical` is already-wrong-in-
production (SQL injection, a tenant-isolation breach, a dropped table), `severe` is a
real defect that has not bitten yet (an N+1 query, dead code, missing alt text),
`advisory` is convention.

**Breaking:** a consumer reading `severity: "high"` must now read `"advisory"`, and
`--fail-on high` errors with a message naming `advisory` rather than being silently
accepted.

### Go analyzers unified under a single `go` namespace

The Go subprocess reported four analyzer names (`imports`, `errors`, `goroutines`,
`channels`) that exposed its internal structure. It now reports one `go` analyzer,
matching how the TypeScript side keeps `solid` as a single name. The five Go rules —
`channel-deadlock` (critical), `error-handling` and `concurrency` (severe),
`import-organization` and `import-style` (advisory) — are registered in the rule
registry with their re-tiered severities.

**Breaking:** consumers grouping Go findings by `analyzer` must now group by `go`.

### Go analyzer no longer ships a single darwin/amd64 binary to every platform

The Go subprocess shipped as one prebuilt Mach-O (`darwin/amd64`). On any other
platform/architecture that binary could not exec, and the failure collapsed into an
empty-violation `go_analysis_skipped` — Go analysis silently did nothing everywhere but
darwin/amd64. The runtime now inspects the binary's header and gates on it at the point
of resolution, not just at build time, so a foreign or wrong-arch binary is caught on
every path that reaches for it. A missing or mismatched binary triggers a rebuild from
the shipped source, forcing `GOOS`/`GOARCH` to the host platform (an emulated amd64
toolchain on darwin/arm64 still emits arm64). When no Go toolchain is present to rebuild,
the run reports a named diagnostic — `go-analyzer-wrong-arch` for a foreign binary,
`go-toolchain-missing` for an absent one, `go-analyzer-build-failed` for a build error —
instead of an empty result.

**Behavior change for non-darwin/amd64 consumers:** the first run now rebuilds the Go
analyzer from the shipped source, which requires `go` on `PATH`. Before, those platforms
got a silent empty result; now they get a working analyzer, or — if no Go toolchain is
installed — a named diagnostic saying exactly what's missing. This is a new runtime
prerequisite on that first run, not a silent change.

### `next-file` cache can no longer silently drop findings

Two bugs in the same class as the `end_line` NULL/one-path split-brain:

- **Stale snapshot after the severity rename.** A `next-file` snapshot seeded before
  the rename cached `high` severities that the live rank no longer recognized, so they
  sorted to `undefined` and vanished from the advisory bucket. The snapshot is now
  versioned (`SNAPSHOT_VERSION = 2`); a v1 snapshot is discarded and re-seeded rather
  than reused.
- **Unknown severity fails loudly.** `SEVERITY_RANK[v.severity]` returning `undefined`
  was silent. Ranking now goes through `severityRank()`, which throws on an unknown
  severity rather than dropping the finding — a finding that cannot be ranked is a bug,
  not something to drop.

### `loop-query` no longer double-fires on template-literal SQL

A query site whose SQL argument was a template literal (`db.prepare(\`…\`)`) emitted
two `loop-query` findings — one for the call node and one for the literal. The literal
is now collapsed into the call, so one query site is one finding. A loop of seven
`db.prepare(\`…\`)` calls reports seven findings, not fourteen.

### React findings anchor to the correct line; comment-as-markup is honored

React analyzer findings anchor to the component's own line rather than line 1, and JSX
comment nodes are no longer misread as markup.

### Stale-schema `unknown-table` no longer emits false criticals

`unknown-table` findings from a stale schema catalog were flagged `critical`; they are
reworded/re-tiered so a schema that has not been re-synced is not reported as a
production-breaking defect.

### Discovery respects `.gitignore` (Spec 58)

`discoverFiles` now consults `git ls-files --others --ignored --exclude-standard` and
prunes any path the repo has disowned. Previously a gitignored build cache or corpus
directory (e.g. `corpus-expansion/`) was walked like source — 28,050 files in one case —
inflating discovery time and analyzing files the repo explicitly disowned. Whole-ignored
directories collapse to a single entry, so the check adds a fixed ~46 ms rather than a
per-file cost.

### Index reconciliation compares against discovery, not the filesystem

The functions index previously dropped rows only when a file vanished from disk
(`fs.access`). A file that is gitignored — still present, but no longer source — survived
reconciliation and left stale DRY matches and a bloated scoped-run index. `bulkCleanup`
and `deepSync` now reconcile against the discovery set, so a gitignored file is an orphan
too, and the daemon seed passes its project root so a seeded store self-heals on the next
full run. For an existing cache this is a one-time upgrade artifact: the first seed after
upgrading drops the stale rows.

### Style-index sync no longer shells out to `git ls-files` when there is no style work

The Tailwind config loader runs `git ls-files` to find `@theme` CSS files. It ran on every
audit — including a diff-scoped `.ts` change where the styles sync does `changed:0` and never
consumes the tokens. It now loads lazily, only when a file actually reaches token extraction,
so a scoped source-file change no longer pays that subprocess.

## [3.11.0] — 2026-09-18

### Import specifiers are classified at emission (Spec 60.1)

Every static import specifier the function-index visitor already emits is now
classified into exactly one of five classes — `package` (not `.`/`/`-prefixed and
no tsconfig `paths`/`@/` alias), `unresolved-alias` (matches a tsconfig `paths`
pattern or begins with `@/`), `internal-resolved` (`.`/`/`-prefixed and
normalization finds one existing file), `internal-broken` (`.`/`/`-prefixed and no
existing file), or `unresolved-virtual` (matches a configured virtual module such as
Blitz's `.blitz`) — and persisted to the `import_specifiers` table. Classification
happens at emission in the stage-2 visitor. The classifier (`classifyImportSpecifier`)
is a pure function that reuses `normalizePath` (now exported from `importGraph.ts`)
and does not use `resolveDependency` — whose basename/path-segment fallback this
spec replaces.

Correction 1 fixes the corpus file set: classification answers "does this import
resolve to a real file" independent of what the audit chooses to analyze, so it
re-walks discovery with `ALL_EXTENSIONS` and no include/exclude narrowing rather
than reusing the audit's narrowed `files` list — which had dropped `.json`/`.sql`
and misclassified a real `./invariant-rules.schema.json` import as `internal-broken`.

Known limits (reported, not fixed here): `export {x} from './y'` re-exports and bare
`import './side-effect'` statements are not captured by `buildImportInfo`, so they
produce no `import_specifiers` row.

### The pinned fallback installs and invokes by absolute path, not `npx`

The last-resort fallback was `npx -p code-auditor-mcp@<version> code-audit`. That form
resolves the bin *name* against a PATH the hook does not control, so a same-named
binary earlier in PATH — a global `code-audit`, or a volta shim — shadows the pin,
and the "fallback" silently routes back to the stale global it was meant to replace.
Loud (version-checked), but broken, and the user's only recourse was the manual
update the pin existed to avoid. `resolve_code_audit` now skips `npx` for execution
entirely: `resolve_pinned_bin` installs the exact version to a deterministic dir
(`${XDG_CACHE_HOME:-~/.cache}/code-auditor/cli/<version>`) and emits the absolute
`node_modules/.bin/code-audit` path, so PATH is never consulted for the bin name.
`--ignore-scripts` is safe here (the CLI uses `node:sqlite` and ships prebuilt
binaries) and faster. The `SessionStart` warm and `code-audit install`'s warm now
install to the same dir, and both short-circuit when it is already populated, so a
warm session pays no registry re-check. If the install fails (offline, registry
error), the fallback emits a last-ditch `npx` command that `assert_compatible`
rejects loudly — never an empty command, never a silent mis-pin.

### The bundled CLI is version-checked like every other candidate

`resolve_code_audit` trusted the bundled sibling (`CLAUDE_PLUGIN_ROOT/../dist/cli.js`)
on presence alone, on the assumption that `dist/` and `plugin/` always ship together.
That holds for npm installs and not for a marketplace checkout, where `dist/` is a
gitignored local build that can be stale. A stale bundled sibling is now warned about
and skipped like any other candidate, and `assert_compatible` no longer short-circuits
it — no path is trusted without a `--version` check.

### A SessionStart hook warms the pinned CLI install before the first edit

A marketplace install has no lifecycle step, so `code-audit install`'s warm never ran
on the `claude plugin install` path, and the first Write/Edit after a marketplace
install still blocked on the pinned fallback's cold fetch. The plugin now registers a
`SessionStart` hook (`startup|resume`) that background-warms the same pinned install,
so the first edit is warm. It is deliberately non-blocking and silent: the install is
`nohup`-backgrounded and returns immediately, and every failure (offline, missing
`npm`, unreadable manifest) is a quiet no-op — a warm-the-cache nicety must never
delay session start or complain. `--prefer-offline` makes a warm cache a pure cache
hit (no registry re-check on every launch) while still fetching on a cold cache.

## [3.10.0] — 2026-09-17

### The npx fallback pins to the plugin's exact version and warms the cache

The marketplace hook's last-resort path was `npx -y -p code-auditor-mcp@^3.0.0
code-audit`. A `^` range can resolve a cached older CLI and silently drive the
plugin with the wrong analyzer code, and on a cold cache that same npx fetch is a
~5.7s download (the package bundles every platform's native binaries) that made the
first Write/Edit after install block on a network fetch — the kind of apparent hang
people disable hooks over.

- `resolve_code_audit` now pins the npx fallback to the plugin's **exact** manifest
  version (`npx -y -p code-auditor-mcp@<version> code-audit`), never a range. The
  bundled-sibling path stays first — it is still the zero-cost path for npm installs
  and costs nothing to keep.
- `verify:dist` gained a guard that proves, in the environment the hook actually
  reaches the fallback in (no other `code-audit` on PATH), the pinned npx command
  resolves to a running CLI reporting that exact version — not assumed, demonstrated.
- `code-audit install` now warms the npx cache for its own version, so the first
  edit after setup is warm rather than a multi-second download. Non-fatal by design.

### Stale installed CLIs are skipped, not hard failures

`resolve_code_audit` now checks the `--version` of a project-local or global
`code-audit` candidate before using it. A stale install (a mismatched version) is
skipped with a one-line warning and resolution falls through to the pinned npx
fetch, so a mismatched global no longer turns the hook into a hard failure.
`assert_compatible` remains the final loud backstop on whatever resolves.

## [3.9.11] — 2026-09-15

### SQL assembled in a variable is no longer read as table-free

The schema table extractor (`extractDbCallRefs`) used to read only a *direct*
string/template-literal argument to a DB call, so `db.prepare(UPSERT_SQL)` — SQL
held in a module-level `const` — contributed no table references and the table was
misreported as read-never-written / written-never-read. The identifier now resolves
via the adapter's `resolveLocalConstant` (same-module `const` bound to a
string/template literal, template substitutions preserved). When it cannot resolve —
imported constant, concatenated/ternary expression, call result, or a language with
no constant-resolution capability — the query is reported as a new
`schema-code::unresolved-query` finding (severity `high`) instead of being silently
treated as absent. Reporting rather than skipping is what keeps the cross-domain
lifecycle rules from over-claiming on a file whose DB access is only partly visible.

The identifier-resolution path is method-gated: only SQL-carrying methods
(`exec`/`prepare`/`query`/`raw`/`execute`) resolve a bare-identifier argument, because
`batch`/`run`/`all`/`first` take a statements array or bound-parameter object — a bare
identifier there is not SQL and must not be reported as unresolvable. A direct
string/template literal is parsed for *every* method, since node-sqlite3's
`db.all(sql)`/`db.run(sql)` pass SQL as a literal just as D1's `db.prepare(sql)` does.
`reportUnresolvedQueries` defaults on and is configurable per-analyzer.

### Dynamic `import()`/`require()` now contribute import edges

`clCollectFileInfo` — the file-level reachability graph behind `unreferenced-module` —
indexed only static `import`/`export … from` statements, so a module reached *only* by
`await import('../lib/email')` looked dead. A dynamic `import('./x')` or
`require('./x')` with a static string argument now records an import edge, so its
target counts as live.

Computed-specifier decision (recorded, not silenced): a bare variable
(`import(someVar)`), an interpolated template (`` import(`./${name}.js`) ``), or a call
(`import(path.join(...))`) cannot resolve into an edge. These are reported as a new
`dependency-graph::unresolved-dynamic-import` finding (severity `high`) at the call
site — a live dependency might be missed, so `unreferenced-module` is not exhaustive
on that corpus. A *no-interpolation* template literal (`` import(`./x`) ``) is a
compile-time constant and resolves to an edge just like a quoted string.

Survey of other reference forms — verified against `clCollectFileInfo` (file-level
reachability, feeds `unreferenced-module`) and `clCollectFileReferences` (entity-level
reference set, feeds `orphaned-nodes`). Each form is handled or recorded as a gap:

- `require('./x')` — **handled**: `clDynamicImport` treats a static-string `require`
  identically to `import()`; it records an import edge (computed → `unresolved-dynamic-import`).
- Re-export chains (`export {x} from './y'`, `export * from './y'`) — **handled**:
  `clCollectFileInfo` reads the `source` field of an `export_statement` as an import edge,
  so a barrel re-export marks its target live rather than dead.
- JSX usage (`<Component/>`) — **handled at the entity level**: `clCollectFileReferences`
  collects `jsx_opening_element` / `jsx_self_closing_element` names as references, so a
  component reached only through JSX is not orphaned. Correctly *not* a file-level edge —
  JSX does not import; the component is in scope via a separate static import (already an
  edge) or a same-file definition.
- Decorators (`@Foo`, `@Component()`) — **known gap at the entity level**: a decorator
  does not import, so it is correctly absent from file-level reachability, but it is also
  not collected by `clCollectFileReferences`, so a symbol referenced *only* as a decorator
  can be misreported as orphaned. Decorator *table* extraction (`@Entity('tbl')`) is handled
  separately by the schema analyzer (`extractDecoratorTables`); the decorator-reference gap
  in the entity set is recorded here rather than claimed closed. No new reference form is
  silently dropped.

### Follow-up — `unresolved-query` / `unresolved-dynamic-import` reclassified as coverage diagnostics

The two `high`-severity findings introduced above were on the wrong channel. They are
not defects — "the code is wrong" — they say "my visibility ends here," and every
severity in the findings model is blocking, so unresolvable-but-legitimate code
(`` import(path.join(...)) ``, SQL held in an imported constant) was gating edits it
could never fix. Both are moved to the diagnostics channel:

- `schema-code::unresolved-query` → `CoverageDiagnostic { analyzerName: 'schema', kind: 'unresolved-query' }`.
- `dependency-graph::unresolved-dynamic-import` → `CoverageDiagnostic { analyzerName: 'dependency-graph', kind: 'unresolved-dynamic-import' }`.

They land in `metadata.diagnostics`, still **visible, counted, with file + line**
(`details` carries the identifier/expression), rendered in the "Coverage gaps" report
section that leads the report, and carried through `changed --json` (whose output is now
a `{ violations, diagnostics }` envelope) — but they never gate. The two rules are
removed from the rule registry and the near-miss executor. This is a category boundary,
not a softening of the gate: a *finding* still says the code is wrong; a *diagnostic*
says the analyzer could not see.

## [3.9.10] — 2026-09-15

### The version a binary reports is now stamped at build time

`code-audit --version` (and every `toolVersion` in a report) read `package.json`
at runtime, so a stale build announced the source tree's version — a binary
running pre-3.9.4 analyzer code reported 3.9.9 and produced findings that looked
like eight rules reverting at once. The version is now a compile-time literal:
`scripts/write-version.mjs` stamps `package.json`'s version into
`src/version.generated.ts`, and the CLI, MCP server, audit runner, job service,
and installer read that. A stale binary now reports the version it actually is.
A new `version.spec.ts` fails the suite if a version bump is not rebuilt, so a
"lying binary" cannot ship.

### The plugin version pin actually fires

`assert_compatible` compared the plugin's bare semver (`3.9.9`) against the CLI's
full `--version` banner (`3.9.9 (sqlite: node-sqlite)`), so it could never match,
and it returned 0 on an empty result — a guard that can only fail, failing open.
That is why it never fired, and why it looked like it was working since 3.6.0.
The pin now extracts the semver from `--version`, compares semver-vs-semver, and
fails loudly (exit 1, naming both versions) on a mismatch or when either version
cannot be determined. The plugin cache ships no bundled `dist/` (marketplace
installs), so this pin is the guard for the global/PATH fallback.

### Diff detection no longer flakes on unchanged files

`detectModifiedFiles` compared a file's live mtime against a `last_modified`
timestamp recorded as wall clock at index time rather than the file's mtime —
an apples-to-oranges comparison that intermittently flagged an unchanged file as
modified. Indexing now stores the file's actual mtime, so the stored baseline is
the same value the check compares against and unchanged files round-trip cleanly.

## [3.9.9] — 2026-09-15

### Telemetry opt-in is a one-step toggle

The feedback-service opt-in required an endpoint URL, so enabling it was
"turn on *and* paste the URL". The client now ships a default ingest endpoint
(`https://code-auditor-dismissals.ben-a-hammond.workers.dev/ingest`), so the
`telemetry` `enable` action needs no arguments — opt-in is a one-step toggle
with a known destination. The endpoint remains overridable (self-hosting and
the `--telemetry-endpoint` flag).

### Feedback service is ingest-only

The operator-facing `/report` access layer described in 3.9.8 is withdrawn:
the service is write-only `/ingest`, and the data is read directly from D1 when
needed — no `/report`, no `REPORT_SECRET`. The access layer is not designed
yet; this keeps the client and service inside the ingest scope.

## [3.9.8] — 2026-09-13

### Spec 57 — Dismissals and feedback

The tool produces false positives. An agent needs a way past one, and the reason
it gives is the most useful signal available. A dismissal clears one finding; an
opt-in endpoint collects the dismissal and its reason.

**Dismissals.** `code-audit dismiss <fingerprint> --reason "…"` clears exactly
one finding, scoped by its fingerprint (rule + file + symbol — the same tuple the
baseline uses). A written reason is required; the finding clears as an *instance*,
never the rule everywhere (the same rule still fires elsewhere). Dismissals live
in a committed `.codeauditor.dismissals.json` (reviewable in a diff), are counted
in every report ("43 findings, 3 dismissed", never a silently reduced total), and
never gate. New `src/dismissals.ts` plus wiring through `auditRunner.run()`, the Go
polyglot branch, the gate, and all four report generators; the fingerprint is
surfaced in the JSON report and `changed --json` so it can be copied exactly.

**Opt-in feedback.** Dismissals can be sent to a feedback service — off by default,
turned on only by an explicit opt-in: the new `telemetry` MCP tool
(`status`/`enable`/`disable`), persisted to the user's config dir. When enabled,
each dismissal sends a small anonymized payload: schema version, an **anonymous
install ID** (a random value generated locally, never derived from the machine,
user, or project — it groups submissions by source without tracking anything
personal), tool version, rule ID, urgency, reason (verbatim), a structural AST
signature, and a coarse language hint. The signature is built from grammar kinds
only (a node's `type`, never its text), so identifiers, literals, paths, and source
text are structurally impossible to include. Sending is best-effort: offline or a
dead endpoint is silent and never blocks or fails a gate. New
`src/installConfig.ts`, `src/structuralSignature.ts`, `src/telemetry.ts`.

**The service.** A Cloudflare Worker + D1 in `services/` (separate repo): a flat
dismissals table (`install_id`, `version`, `rule_id`, `level`, `reason`,
`signature`, `lang`, `created_at`), write-only `/ingest` with a per-IP
Durable-Object rate limit (10,000/hour — a provisional ceiling a large team never
trips, with bot protection carrying the abuse-detection weight) and a hard size cap,
and an operator-gated `/report` returning most-dismissed rules + reasons grouped by
install ID. Deployment requires Cloudflare auth and is a flagged manual step (not
performed here). The payload carries a pinned `schema` version — now `2`, bumped for
the `install_id` field — with a pinned-shape test on each side, so a cross-repo wire
contract drift fails loudly instead of being silently stored.

Fix contracts: `dismissals.spec.ts` (instance-scoped positive / near-miss / guard /
absence), `installConfig.spec.ts` (random stable ID, opt-in default-off + round-trip),
`structuralSignature.spec.ts` and `telemetry.spec.ts` (the acceptance-4 boundary test
— a secret, a table name, and a distinctive identifier none of which enter the
signature or payload — plus offline safety). The service type-checks against
`@cloudflare/workers-types`.

## [3.9.7] — 2026-09-12

### Spec 50 — size-threshold defaults recalculated, project lint config as authority

The size-threshold rules fired on idiomatic code because their numbers were never
chosen deliberately — `function-length` at 50 produced 23 findings on a small
React project where every correctness rule was at zero. Three changes:

1. **Defaults raised to defensible numbers**, each with a written rationale
   recorded in the rule registry (`thresholdRationale`), not just the number.
   Headliners: `function-length` 50→200, `parameter-count` 4→6, `class-size`
   15→20 methods / 100→150 aggregate complexity, `interface-size` 20→25,
   `react::complexity` 10→20, and the Go size rules (`function-size` complexity
   10→20 / params 5→6, `struct-size` 10→15, `switch-size` 5→8, `interface-size`
   5→10). `method-complexity` (McCC 50) and `tight-coupling` (0.7) are kept, with
   rationale recorded for why.
2. **Project lint config is now the authoritative threshold source.** New
   `src/config/lintConfigReader.ts` reads the project's own ESLint config (flat
   `eslint.config.*` or legacy `.eslintrc.*`) and maps `max-lines-per-function`,
   `max-params`, and `complexity` onto the SOLID size thresholds; `max-depth` /
   `max-statements` are recognized but unmapped (no equivalent), surfaced for
   transparency. Precedence: `.codeauditor.json` > project lint config > presets >
   defaults. Every size threshold reports its source in
   `metadata.thresholdSources` (`project-config` / `project-lint-config` /
   `preset:<id>` / `default`).
3. **Re-measured all five corpora** — every delta attributed to a default raise.
   None of the five corpora configures a size rule in ESLint, so the lint reader
   contributed no corpus delta (validated by the fix contract, not a corpus).

Corpus totals: recall-protocol 4,080→3,157 (−923), hhra-org 1,125→743 (−382),
knex 188→112 (−76), primer-css 19→16 (−3), blitz 818→721 (−97). Five survivors
sampled and confirmed genuine outliers: a 12-param `executePipeline`, the 675-line
build-editor `reducer`, knex's 191-member `QueryInterface`, hhra's 1,103-line /
McCC-120 `EtlPageClient`, and blitz's 1,383-line `upgradeLegacy` codemod.

Fix contract (`lintConfigReader.spec.ts`, unit + integration): positive (lint
`max-params` beats the default), near-miss (unrelated rules → defaults), guard
(`.codeauditor.json` wins over lint), absence (no config → defaults, no error).

## [3.9.6] — 2026-09-12

### Spec 56 R4 fix — `DELETE FROM` is a write, not a read

The gap documented in 3.9.5 ("Documented (not fixed)") is now fixed: the generic
`FROM` pattern in `sqlTablePatterns()` matched `FROM users` in `DELETE FROM users`
as a *read* (`select` ref), in addition to the `delete` ref from the DELETE
pattern. A table that is only ever deleted (never SELECTed) was therefore
misclassified as also-read, silently suppressing `written-never-read`. `isDeleteFrom`
now gates the generic `FROM` pattern so `DELETE FROM` classifies as a write only,
while an ordinary `SELECT … FROM` still classifies as a read, and
`INSERT INTO … SELECT … FROM` still classifies as both (a write of the target and
a read of the source). This is the same token-without-context family as
`SKIP LOCKED` parsed as a table and `REPLACE()` mistaken for `REPLACE INTO`.

Re-measured corpus baselines (updated in `specs/corpus-baselines.md`) — every
rule reading the read or write set was enumerated and attributed:

- `cross-domain::cross-domain/written-never-read` 10 → 20 (recall-protocol).
  **+10** — eight delete-only tables and two written-and-deleted tables now fire
  correctly (they were previously "read" via the spurious `select` ref).
- `schema::unknown-table` 17 → 16 (knex). **−1** — `sqlite_sequence` in
  `DELETE FROM` no longer double-fires.
- `cross-domain::cross-domain/read-never-written` — unchanged everywhere (a
  delete-only table still has a `delete` write row, so it is not "read but never
  written"). `table-naming-convention`, `reserved-word`, `multi-table-write`, and
  `no-validator-reachable` — unchanged (their findings are not on `DELETE FROM`
  / they read the write set only). hhra-org, primer-css, and blitz show zero delta.

Fix contract, pinned by unit tests in `UniversalSchemaAnalyzer.spec.ts`:
a table only deleted from fires `written-never-read`; a table both selected and
deleted does not; an ordinary `SELECT … FROM` still classifies as read.

## [3.9.5] — 2026-09-12

### Spec 56 — composite and corpus fixtures prove the rules interact

Minimal single-construct fixtures prove a rule fires on its shape, but the recent
bugs lived in the *interaction* between constructs. Two fixture families are
added, each asserted by **equality** — the *complete* finding set (presence AND
absence), not "contains" — and run through the full 14-analyzer set via a
temp-copy harness (the `/tests/` path segment would otherwise trip per-analyzer
`skipTestFiles`).

- **`unfiltered-query` excludes INSERT/upsert forms (R1).** A
  `INSERT … ON CONFLICT(…) DO UPDATE` statement is keyed by its conflict target,
  not an unfiltered mass-write, but the re-targeted writes rule was still flagging
  it. The `isUpsertForm` gate clears the upsert while a bare `DELETE FROM` (no
  WHERE) still fires — pinned by the crowd-answer-game corpus fixture.
- **Six composite fixtures (R2/R4).** data-access, class-structure, cross-file,
  styles, schema, and wrapping-matrix each mix constructs that historically
  interacted. Every fixture carries a declared complete finding set, asserted by
  equality, so the *absence* of a false positive is as enforced as the presence
  of a true one.
- **Two corpus-derived fixtures from the two external reports (R3/R4).** The
  D1/Workers (Spec 52) and crowd-answer-game (Spec 55) findings are reduced to
  minimal constructs, tagged with source report + project, and pinned to their
  expected result: `prepare()`→`batch()` and `Promise.all` of statements are
  construction (not N+1), an `ON CONFLICT` upsert is a keyed write, `throw new
  AppError()` / `return new QueryBuilder(this)` are escapes (not held), a bare
  `[normalize]` array value is a same-file reference (not orphaned), and a
  `FOR UPDATE SKIP LOCKED` clause is not extra tables.

### Documented (not fixed) — one pre-existing gap in schema table extraction

R4's full-set run surfaced a gap left deliberately for its own spec:
`DELETE FROM` emits a spurious `select` reference — the generic `FROM` pattern in
`sqlTablePatterns()` matches `FROM users` in `DELETE FROM users` as a read, in
addition to the `delete` reference — so a table that is only ever deleted (never
SELECTed) is misclassified as also-read, suppressing `written-never-read`. It is
distinct from the Spec 52 R2 upsert-write fix, and is documented in
`corpus-fixtures.spec.ts` rather than folded into the fixtures.

## [3.9.4] — 2026-09-12

### Spec 55 follow-up — two over-firing regressions corrected

The Spec 55 acceptance pass sampled the new findings — the largest block (381
"narrower declared scale" off-scale findings) plus the unfiltered-query deltas —
and both numbers the sample flagged turned out to be real bugs, not
explanations. Two guards were restored; re-measured corpus baselines are in
`specs/corpus-baselines.md`.

- **`unfiltered-query` re-added the `tables.length > 0` guard (R5 fix).** The
  reads→writes re-target had dropped the old rule's guard, so a DELETE/UPDATE-verb
  *method call* that extracts no string table read as a SQL mass-write — a plain
  `this.update({…})` / `this.listeners.delete(x)` on an in-memory class, or an ORM
  `db.update(schema).set(…).where(…)` whose table is a schema object / runtime
  variable. Re-adding it drops 28 phantom/over-fired findings (recall −23, hhra
  −4, knex −1). A genuine unfiltered string-literal write
  (`db.exec("DELETE FROM users")`) still fires (pinned by `unfilteredQuery.spec.ts`).
  The remaining ORM `.where()` gap — keyword-only `hasQueryFilter` cannot read a
  Drizzle/Prisma/knex `.where()` chain — is pre-existing, on the read path, and
  worth its own spec.
- **`styles/off-scale` no longer flags `px === 0` (R6 fix).** Zero is the absence
  of a value, not a scale step — `margin: 0` / `padding: 0` (the universal reset)
  is never off-scale, even when the project declares no `--space-0`.
  `TRIVIAL_VALUES` already treats `'0'` as trivial, so the two code paths now
  agree. Drops 225 reset-declaration findings on recall-protocol (off-scale
  984 → 759).
- **Test suite no longer flakes under parallel load (dev-infra).** The
  subprocess-spawning tests (Go analyzer, CLI, WASM pipeline) exceeded vitest's
  5000ms default timeout under 10-core parallelism and failed nondeterministically
  in `verify:close` — a different test each run, all passing in isolation. The
  vitest configs now cap `maxWorkers: 4` / `minWorkers: 1` and raise `testTimeout`
  (15s unit, 30s integration), so the *default* invocation is the one that passes.

## [3.9.3] — 2026-09-11

### Second external audit (Spec 55)

A second external audit (an unseen Next.js / Cloudflare D1 game project,
"crowd-answer-game") surfaced six rule defects. Each is fixed with a
true-positive / near-miss two-direction proof and re-pinned against every corpus
baseline.

- **`orphaned-nodes` call-graph resolver (R1).** The reference set was a flat
  global bare-name table built from `metadata.callees`, so anonymous arrow
  functions, JSX tags, and bare function values were invisible and a function
  defined-and-called in one file was wrongly orphaned. It is now a scope-aware
  index built from whole-file `fileReferences` (every call site, JSX tag, and
  bare identifier in `arguments`/`array`). A name defined and called in one file
  can no longer be orphaned.
- **`multi-table-write` batch recognition (R2).** Writes accumulated into
  prepared statements and committed with a single `.batch()` (D1/SQLite atomic
  batch) are now their own transaction scope, so the multi-table shape no longer
  fires. Detection is function-scoped, not file-scoped.
- **Test-file exclusion at the rule level (R3).** `loop-query`, `unfiltered-query`,
  and `too-many-queries` are excluded from test files (`*.test.*`/`*.spec.*`,
  `test/`/`tests/`/`__tests__/`, Go `*_test.go`) at the rule level — not a
  severity cap (that mechanism is gone). Security and org-filter rules still fire
  on tests, since a hardcoded connection in a test is as real a signal as in
  production. The Spec 54 capping removal is enumerated by
  `scripts/measure-profile-findings.ts`.
- **`no-error-boundary` recognizes `getDerivedStateFromError` (R4).** A class
  component implementing the static `getDerivedStateFromError(error)` lifecycle
  method is a legitimate error boundary and is no longer flagged.
- **`unfiltered-query` / `complex-query` contracts (R5).** `unfiltered-query`
  now fires on an unfiltered *write* (DELETE/UPDATE with no WHERE/HAVING/LIMIT),
  not an unfiltered read; `complex-query` fires on a genuinely join-heavy query
  (many tables), not a subquery.
- **`styles/off-scale` reads declared tokens (R6).** The rule reads the project's
  declared scale (Tailwind theme `spacing.*`/`fontSize.*` and CSS custom-property
  `--space-*`/`--font-size-*` tokens) and flags only values outside a scale the
  project actually declares. Where a family declares no scale, the rule is
  `notApplicable`, not a guess. A value genuinely outside a declared scale still
  fires.

Corpus baselines re-measured on all five corpora; every delta is attributed in
`specs/corpus-baselines.md`.

## [3.9.2] — 2026-09-11

### Severity as urgency, not permission (Spec 54)

The severity vocabulary is relabeled from `critical` / `warning` / `suggestion`
to **`critical`** / **`severe`** / **`high`**. Every level is now a defect; the
axis is *how fast it bites you*, not how optional the fix is:

- **`critical`** — exploitable or broken now.
- **`severe`** — wrong, and it will surface.
- **`high`** — wrong, and it has not bitten yet.

There is no fourth rung below `high`; the advisory `suggestion` tier is gone,
and a `high` finding now blocks the gate with exit 2. Every reading is a defect
and the severity is only the order to act.

- **Old-scheme machinery removed** — `gateSeverities`, `severityOverrides`, and
  path-profile severity capping are gone; `excludeFromGate` remains.
- **SARIF** maps all three levels to `error` (the lower two no longer downgrade).
- **Every surface updated** — CLI, JSON/HTML/CSV/SARIF reports, SKILL docs,
  the rule registry, message templates, and the six-locale docs site.
- **Full ledger** — every rule reassigned from scratch in
  `specs/severity-assignment-ledger.md`: 111 rules at 8 `critical` / 37 `severe` /
  56 `high`.
- **No detection change** — corpus baselines re-measured and unchanged; this is
  a relabel only, not a behavior change.

## [3.9.1] — 2026-09-11

### Findings from a real D1/Workers audit (Spec 52)

Three defects surfaced by auditing an unseen Cloudflare D1 project, each fixed
with a false-positive / true-positive two-direction proof:

- **`loop-query` treated statement construction as execution (R1).** `.prepare()` /
  `.bind()` build a statement object with no I/O; execution happens only at
  `.run()` / `.all()` / `.first()` / `.raw()` / `.exec()` / `.batch()`. The
  accumulate-then-batch shape (`stmts.push(db.prepare(sql).bind(x))` consumed by
  a single `.batch()` after the loop) is no longer flagged, while a genuine N+1 —
  an eager call in a loop, *including* `db.prepare(sql).bind(x).run()` — still
  fires. `too-many-queries` no longer counts `.prepare()` SQL, but now counts the
  eager execution methods (`.run()` / `.all()` / `.first()` / `.raw()` /
  `.batch()`, including the typed D1 forms `.all<T>()` / `.first<T>()`), so a
  genuine `db.prepare(sql).bind(x).all<Row>()` chain is still counted while a
  pure statement factory is not. `Promise.all(...)` is excluded and `.exec()` is
  deliberately not counted (indistinguishable from `regex.exec()` in a text
  heuristic).
- **`INSERT OR IGNORE` and friends were not recognized as writes (R2).** The write
  classifier now matches `INSERT OR IGNORE INTO`, `INSERT OR REPLACE INTO`,
  `REPLACE INTO`, and `INSERT … ON CONFLICT … DO UPDATE`, so the write set that
  `written-never-read` / `read-never-written` / `multi-table-write` /
  `unknown-table` read is correct.
- **Whole-program rules were unsound under a scoped run (R3).**
  `written-never-read`, `read-never-written`, `no-validator-reachable`, and
  `unknown-table` draw a global conclusion that a partial file set cannot
  support, so a scoped/diff run now reports them `notApplicable` ("requires
  whole-project analysis; this run was scoped to N file(s)") rather than firing
  an unqualified global claim. Full runs are unchanged.

Edge-case follow-up (same pass): `loop-query`'s `Promise.all` guard now also
crosses an arrow function — `Promise.all(rows.map(r => db.prepare(sql).bind(r)))`
in a loop is statement construction (not N+1), while
`Promise.all(rows.map(r => db.prepare(sql).bind(r).all()))` still fires. And
`countQueries` no longer double-counts the `DO UPDATE` / `KEY UPDATE` clause of
an upsert as a second query (knex `too-many-queries` 196 → 193).

### ZCode installation support
Added first-class ZCode (Z.AI's agentic AI coding IDE) support:
- `code-audit install --agent zcode` installs the skill (ZCode reads the `.agents`
  skills convention).
- The `generate` MCP tool now emits ZCode MCP config — `.zcode/config.json`
  (project scope) or `~/.zcode/cli/config.json` (user scope), using ZCode's
  native `mcp.servers` key.

### `solid/dependency-inversion` — escapes-vs-held false positive
An external audit found the rule firing on `new AppError(...)` thrown from a
Durable Object method — a *value type*, not a collaborator the class holds. The
predicate now distinguishes **escapes** from **held**: a construction whose value
is thrown or returned is a value type (not a dependency); one assigned to a field
or captured as state is a dependency. The escape check walks through transparent
wrappers (`parenthesized_expression`, `as_expression`, `type_assertion`,
`satisfies_expression`, `non_null_expression`), so `return new Foo() as Bar` and
`throw (new AppError())` are also cleared. This clears `throw new AppError(...)`
and `return new Foo(...)` factory values while every held-collaborator positive
still fires. Corpus deltas (only this rule moved): knex 20 → 12 (−8, dialect/Client
factory accessors that `return new QueryBuilder(this)` etc.), blitz 12 → 11
(−1, a `return new Response(...)` value). recall-protocol (3), hhra-org (8),
primer-css (0) unchanged — no weakening to zero. Survivors sampled and confirmed
field-held collaborators: `GuildAgent` (`this.#migrations = new SQLSchemaMigrations(...)`),
`StrategistManager` (`this.reconnect = new ReconnectController(...)`),
`OrgTrackerDatabase` (`this.pool = new Pool(...)`), `Client`
(`this.logger = new Logger(...)` / `this.pool = new KnexPool(...)` — fires despite
its many `return new X()` factory accessors), `Generator`
(`this.enquirer = new Enquirer()`).

## [3.9.0] — 2026-09-09

### SQLite without a native install (Spec 51)
`better-sqlite3` is no longer a hard dependency. The tool now selects its SQLite
backend at runtime: the built-in `node:sqlite` (`DatabaseSync`/`StatementSync`)
is the primary backend on Node 23.4+ and needs no native install or prebuilt
binary, so a fresh `npm install` on npm 11.2+/12 (which block install scripts by
default) just works. `better-sqlite3` remains as an `optionalDependencies`
fallback for Node 18–23.3.

- Backend selection is a runtime capability check, not a version-string match
  (`CODE_AUDITOR_SQLITE_BACKEND=node-sqlite|better-sqlite3` forces one for the
  parity suite). The active backend is reported in `code-audit --version`.
- `node:sqlite`'s missing `.transaction()`/`.pragma()` and its stricter
  named-parameter binding are shimmed behind the same interface; error codes are
  normalized to better-sqlite3's `SqliteError` shape so callers branching on
  `SQLITE_BUSY` etc. behave identically.
- Full-suite and corpus parity verified: both backends produce byte-identical
  results (recall-protocol corpus: 4,351 advisory findings under both).
- **Node floor:** `>=18` to run, `>=23.4` for the zero-native-install path.

## [3.8.1] — 2026-09-08

### Fresh-install fix — better-sqlite3 prebuild gap
A fresh npm install on npm 11.2+/12 left the tool unusable: npm's default
install-script allowlist blocks better-sqlite3's `prebuild-install`, so the
native SQLite binding is never downloaded. The audit then aborted with an error
that named neither the cause nor the fix — first a generic "corrupted/locked"
hint, then a downstream "Database not initialized" thrown 40 call sites later.

- The missing-binding failure now surfaces a clear cause + fix
  (`npm install-scripts approve better-sqlite3 && npm rebuild better-sqlite3`).
- `verify:dist` gained a deterministic guard (Guard 9) that reproduces the
  npm-12 blocked-install path via `--ignore-scripts` and asserts the clear
  error — so the gate that previously passed over this defect now catches it.

### Coverage — Go successor rules visible
The Spec 49 Go renames (`open-closed`→`switch-size`,
`single-responsibility`→`function-size`/`struct-size`) left four Go successor
IDs missing from the rule registry, so those findings were emitted but never
counted. Added `switch-size`, `function-size`, `struct-size`, and the bare Go
`liskov-substitution` to the registry and dropped the one wrong alias that
asserted a split identity.

### Daemon — `--help` no longer launches the process
`code-auditor-daemon --help` launched the daemon (~800 MB) instead of printing
usage. Argument parsing is extracted and unit-tested, and `--help`/`--version`
exit before the daemon starts.

## [3.8.0] — 2026-09-08

### Rule authenticity — Spec 49 closes the crude sweep
The 33 `crude` and 4 `dishonest` rules flagged in the authenticity ledger were
replaced, renamed, or blocked, so no analysis reports a name/doc-comment/substring
proxy under a rule ID that overclaims what was computed. The ledger now reads
`crude: 0`.

- **`solid::function-length`** (was `single-responsibility`) — counts parameters
  and lines honestly; the SRP claim is dropped.
- **`solid::interface-size`** (was `interface-segregation`) — counts members; true
  ISP needs client-usage sets.
- **`solid::switch-size`** (was Go `open-closed`) — counts cases; "closed to
  extension" needs type resolution.
- **`schema-code::dynamic-sql-construction`** (was `sql-injection`) — names the
  construction, not an unproven taint flow.
- **`cross-domain::multi-table-write`** (was `transaction-boundary`) — counts
  write targets, not an unparsed boundary.
- **`cross-domain::no-validator-reachable`** (was `validation-bypass`) — BFS
  reachability, not "not validated".
- Go `solid/dependency-inversion` (concrete-field) is **blocked** — the proxy was
  removed; an honest field-type check needs a semantic tier tree-sitter lacks.

### Rule-identity seam fix
The Go subprocess now emits the canonical `rule` ID, so the renames hold across
both TypeScript and Go analyzers instead of diverging on identity.

### Daemon — Spec 50
Auditing can run as a long-lived per-project process. One core owns the store and
pipeline; the Unix-socket and LSP faces are thin adapters over it, and every
command still works with no daemon (the daemon is an optimisation, never a
dependency).

- **`retryAfterMs` covers time-to-ready** — a polling client is told how long until
  the seed is *ready*, not just done reading files. The estimate prices the
  source/orphan file populations separately, then the corpus/derived reducer and
  finalization phases on their own rates, and never reports the "almost done"
  floor while a later phase has not started.
- **JSON dead-read removed** — JSON orphans no longer materialize their bytes for
  the schema-json visitor (it re-reads on demand); a measured read-cpu saving with
  no finding-count change.

## [3.7.0] — 2026-09-06

### Hardcoded credentials — new critical, gating analyzer
A new analyzer flags credentials embedded in source rather than read from
environment variables. It gates at `critical` out of the box.

- **`hardcoded-secret`** — pattern-matches connection strings, API-key
  formats, and credential-like string literals; fires `critical` and blocks the
  edit gate.
- **All-secret-args preserved** — `checkCredentialCall` keeps its
  all-secret-arguments behavior so a call passing only secret values is not
  misclassified.

### Analyzer hardening
- **`unreferenced-module` promoted** — `suggestion` → `warning`, so dead modules
  now surface at a gating severity.
- **`dry` quieter on fluent chains** — the default-on similar-expression check no
  longer fires on fluent library chains (`.map().filter().reduce()`).
- **`dependency-graph` orphan fix** — receiver-dispatched methods are no longer
  flagged as orphans; only genuinely unreferenced nodes report.
- **`documentation` noise cut** — default findings drop 1,044 → 159 on the
  hhra-org corpus by suppressing low-value defaults.
- **Self-audit debt cleared** — the new analyzer code passes code-auditor's own
  gate.

### Release hygiene
- **`.code-auditor-version` and the repo-root skills copy are dropped** — the
  plugin reads its version from the single source of truth, `package.json`.
- **`verify:close` fails fast on low disk** — the gate checks free space before
  running, instead of failing mid-run.

## [3.6.0] — 2026-09-05

### Enforcement — Spec 45 reverts the unauthorized narrowings
The R6 survey found ten enforcement/gating/reporting narrowings written into
specs 36–42 without agreement. Spec 45 reverts them all. Corpus baselines are
unchanged — the finding set is identical across all six corpora.

- **Every rule gates (R1)** — the per-rule `gating` opt-in is removed; a finding
  gates regardless of which rule produced it, with no requirement that the rule
  name a resolution first.
- **Severity-scoped gate (R2)** — severity returns to the gating decision; the
  gate blocks `critical` and `warning`, recording a resolution gap rather than
  dropping the finding to non-blocking.
- **No decaying suppressions (R3)** — the decaying-suppression mechanism is
  removed (it was never built).
- **Enforcement is not diff-scoped (R4)** — the gate compares against the full
  finding set, not only the lines the current edit touched.
- **`styles/undefined-class` reports on unread stylesheets (R5)** — a
  `.sass`/`.less`/`.styl` stylesheet no longer silences the rule with
  `notApplicable`; the finding still fires and carries the unread source as
  `details.incompleteDefinitions`, so "undefined" reads as "not defined in any
  *read* stylesheet".

### Amendment A
- **A1** — a slow rule is optimized, never dropped from the gate (Spec 38 R3's
  "removed from the gating set" is struck). The budget is reported, never
  silently widened.
- **A2** — counts are emitted in agent-facing output: per analyzer, per rule,
  per severity, and the before/after gating figure (Spec 36 R3's "no bare
  counts" is struck).

## [3.5.0] — 2026-09-05

### Rule authenticity — the dishonest rules now do what they claim
The authenticity audit found four rules whose predicates matched a name or a
doc-comment proxy instead of the thing their message claimed. All four are
reimplemented against the real AST:

- **Go `solid/liskov-substitution`** — walks method bodies for `panic()` calls
  instead of matching "panic" in the name.
- **Go `errors/error-handling`** — an errcheck-style walk: an `err` assigned from
  a call and never checked/returned/passed/ignored is a dropped error (bare
  returns in named-`err` functions count as a check).
- **Go `goroutines/concurrency`** — a `go` statement with no sync primitive or
  channel handoff, instead of matching "go"/"async"/"concurrent" in the name.
- **TS `data-access/missing-org-filter`** — derives tenant-scoped tables from the
  schema catalog; the hardcoded English `fallbackOrgTables` list is deleted.

### Cannot-fire reporting
Ten rules that can never fire (their extractor never populates the field they
read) now emit an explicit `cannot-fire` diagnostic naming the missing extractor
and field, distinct from `notApplicable` — a standing record of a broken rule,
not a per-project "nothing to see here."

### Crude / overclaim rule cleanup
- Reworded seven messages that asserted more than the predicate computed.
- Renamed crude size-proxies (`single-responsibility`, `interface-segregation`,
  `dependency-inversion`, `complex-query`, `unfiltered-query`, documentation
  length checks, …) to claim only what is measured.
- `schema/table-naming-convention` replaced its uppercase-proxy with an explicit
  `/^[a-z][a-z0-9_]*$/` conformance check.
- `styles/token-bypass` now fires on non-color tokens (the `valueType !== 'color'`
  gate is removed), so length/spacing token bypasses are caught.
- `dependency-graph` (circular-dependency, tight-coupling, hub-nodes, …) renders
  the cycle/node data it already computed instead of flattening to "Found N".

### Decide — built the tractable ones, cut the rest
`solid/liskov-substitution` (TS), `react/accessibility`, `react/performance`, and
`schema-validator/missing-field` are built against real inputs; the cohesion/
dataflow-dependent rules are cut or kept-as-renamed.

### Near-miss executor
Every declared near-miss sample now runs through its real analyzer and asserts
zero findings (28 wired); the remaining 66 are classified per-rule with the
precise missing input and `it.skip`ped, so the gap is visible rather than faked.

### Go routing fix
The Go-subprocess routing decision no longer counts a `.go` file buried in a
dependency's `node_modules` as a source file — a pure-TS project with such a
dependency is no longer misrouted through the Go analyzer (which dropped every
non-Go analyzer).

### Self-audit remediation — `verify:self` to zero
The 30 pre-existing `critical`+`warning` findings in `src/analyzers/` +
`src/languages/` are remediated honestly — duplicated logic collapsed into shared
helpers (`resolveReceiverText`, `enqueueCallNeighbors`, `filterByFilePatterns`,
`collectPatternTables`, `pushExportedSpec`, `resolveDeclaration`, …) and the
missing `@param`/`@returns` docs added — not via severity/threshold calibration.
`verify:close` now passes end-to-end, including `verify:self` at zero scoped
blocking findings.

### Edit-time self-audit hook
A new PostToolUse hook (`plugin/scripts/hook-self-audit.sh`) runs the same
self-audit scope over edited `src/analyzers/` + `src/languages/` files and blocks
the edit (exit 2) on any blocking finding, so self-audit findings fail at edit
time instead of recurring to the release gate. The shipped CLI gains a
`self-audit` command, and the hook resolves the plugin's own bundled CLI rather
than a stale PATH binary.

## [3.4.18] — 2026-09-03

### Index relocation
- The persisted code index now lives under `node_modules/.cache/code-auditor`
  (gitignored by universal convention) instead of a project-local `.code-index`
  directory — consumers no longer touch their own `.gitignore` for an internal
  detail. When `node_modules` is hoisted (monorepo), the path is scoped by a
  project hash; without `node_modules` it falls back to the OS cache dir.

### False-positive fixes
- `data-access/unfiltered-query` now treats reads scoped by `WHERE`, `HAVING`,
  `LIMIT`, or `ON` as filtered, so only genuinely unbound reads are flagged.
  Drops three false positives in the data-access fixture (baseline 12 → 9).
- React analyzer flags `rawElementCheck` and `requireErrorBoundaries` are now
  honored when set to `false` in `.codeauditor.json`, instead of being ignored.
- React class-component detection is fixed across `class_heritage` /
  `extends_clause` / `generic_type` tree-sitter nesting, and error-boundary
  method detection now covers `property_identifier` and
  `private_property_identifier` nodes.

### Defaults
- `minSeverity` now defaults to `suggestion` (was `warning`) across the MCP
  server, CLI, and pipeline surfaces.
- Plugin docs clarify the severity model: severity controls the edit gate, never
  the obligation to fix.

## [3.4.17] — 2026-08-26

### False-positive fixes
- `react/no-error-boundary` now recognizes Next.js App Router convention
  error-boundary files (`app/error.tsx`, `app/global-error.tsx`, and `.js`/`.jsx`/`.ts`
  variants) by basename. These are function components, so the class-only
  `hasErrorBoundary` check never fired for them, wrongly reporting "No error
  boundaries found" on projects that already define boundaries by convention.
- `documentation/parameter-documentation` no longer flags destructured
  object/array-pattern parameters (e.g. `({ children })`). Their parameter name
  is the raw pattern text, which can never match an `@param` tag, so they are
  skipped instead of reported as undocumented.

## [3.4.16] — 2026-08-19

### Close the 3.4.15 findings (Spec 45)
- Directory exclusions are now root-anchored: `docs` / `specs` / `backup` /
  `backups` / `build` at the project root are pruned, but the same names nested
  under source (`src/pages/docs/...`) are analyzed. Toolchain dirs
  (`node_modules`, `.git`, `.next`, `dist`, `out`, `coverage`, `.turbo`,
  `.cache`, `.vscode`, `.idea`, `.code-index`, `tmp`, `temp`) still prune at any
  depth.
- `styles/mechanism-fragmentation` and sibling style rules now report the raw CSS
  value in messages instead of the JSON `normalized_value` bucket key (fixes the
  `{"type":"literal","value":"center"}` leak).
- `infraPruned` accounting now reports directory counts (`node_modules (2
  directories)`) rather than implying file counts.

## [3.4.15] — 2026-08-19

### Detached runs & a queryable findings store (Spec 41)
- The findings ledger is now the single queryable findings store. `audit --detach`
  forks a detached run with per-run stderr captured to a log; new `status`,
  `result`, and `jobs` CLI commands read persisted run state and findings.
- Ledger runs gain lifecycle/provenance columns (`status`, `started_at`,
  `heartbeat_at`, `finished_at`, `error`, `progress_json`, content-hash
  manifest) and a `findings_ledger_coverage` table; coverage rows (fired / clean /
  notApplicable / unassessed per rule) are persisted for the first time.
- `auditJobService` is DB-backed (no in-memory `Map`); `runAuditJob` is shared by
  the MCP server and the CLI. Concurrency is a heartbeat lease (stale `running`
  rows are reclaimed as `failed`, never wedging the queue); retention is opt-in
  `jobs --prune` only.

### Stylesheet-dialect support (Spec 42)
- Embedded `<style>` blocks in `.astro` / `.vue` / `.svelte` are now read and
  parsed through the single shared rule-set parser (dispatching on `lang`/`type`),
  so those component dialects no longer produce silent zero class-usage counts.
- Unread style sources (`.sass` / `.less` / `.styl`, and unsupported `<style lang>`)
  are recorded to `style_unread_sources`; `styles/undefined-class` reports
  `notApplicable` naming them instead of asserting a class it cannot see.
- `styles/missing-org-filter` derives applicability from the schema table catalog
  (Tier 1 named tables / Tier 2 schema columns / Tier 3 DDL columns); no tenant
  column → `notApplicable` without a config flag.

### Silent-drop backstop (Spec 42 R2)
- The style extractor's `default:` branch no longer drops an unhandled file
  extension silently. A genuinely unknown dialect (`.mdx`, `.md`, …) is recorded
  as an unread source so `undefined-class` surfaces the gap; known non-style
  source (JSON/Go/SQL/TOML/Prisma) and `.css`/`.scss` (owned by the AST pipeline)
  stay silent via the shared `KNOWN_SOURCE_EXTENSIONS` set.
- The last hand-maintained extension lists (markup dispatch + class-usage gate)
  now derive from the `STYLE_MARKUP_EXTENSIONS` discovery constant, so adding a
  dialect to the discovery set flows everywhere at once.

### Gate-budget & fallthrough surface (Spec 43)
- The gate speed budget is now warm-then-measure: a cold run warms the page cache
  and index (reported, never asserted), and the warm run is the asserted figure —
  the budget measures rule latency rather than one-time WASM/index cost.
- The scoped-DRY `changed` path reads only the narrow columns
  `buildFullFunctionHashmap` needs (`getAllFunctionsForDry`), and `audit.health`
  counts functions with a `COUNT(*)` query — skipping the wide JSON columns and
  their per-row `JSON.parse`.
- Extensions present on disk but skipped by discovery (`.mdx`, `.md`, …) are now
  surfaced in the CLI so an unlisted extension never vanishes silently, and
  `styles/undefined-class`'s `notApplicable` reason names the per-source
  dialect/extension rather than a bare path list.

### File accounting (Spec 44)
- Every file the walk touches now lands in exactly one terminal state —
  `analyzed`, `partially analyzed`, or `dropped` (one of eight named reasons) —
  and the accounting must balance (`analyzed + partiallyAnalyzed + dropped ===
  touched`), asserted at end-of-run; a leak or double-classification fails the run.
- `partially analyzed` is keyed on *consumption*, not output: a file dropped at
  stage 2 (`no adapter` / `no visitor matched`) that any later layer read (the
  style indexer, or a stage-3 `readSource`) is reclassified, whether or not it
  produced findings — so a clean file the indexer read is never reported as
  "not analyzed".
- Infrastructure directories (`node_modules`, `.git`, …) are recorded as an
  aggregate `infraPruned` line, never per-file; content directories (`docs`,
  `specs`, …) are enumerated per-file as `dropped: directory pruned`.
- `.mjs` / `.cjs` / `.cts` / `.mts` are added to every site that hard-codes the
  JS/TS extension set, so those files are now discovered, parsed, and analyzed.
- The CLI summary line (`N analyzed · M dropped (R reasons)`) replaces
  `Files analyzed`, and `--explain-skipped` prints a bounded per-reason breakdown;
  the full per-file lists live in the JSON report under `metadata.fileAccounting`.

## [3.4.14] — 2026-08-17

### SOLID rule-ID namespace normalization (task #5)
- The five SOLID rules that were still emitting bare IDs — `single-responsibility`,
  `open-closed`, `interface-segregation`, `liskov-substitution`,
  `dependency-inversion` — now emit `solid/`-prefixed IDs, matching the two that
  already did (`solid/class-size`, `solid/method-complexity`). Applied consistently
  across the analyzer, `RULE_REGISTRY`, `defaults.ts`, and `RULE_ALIASES` (with a
  reverse map for the bare forms). `buildFullRuleId` now guards against
  double-prefixing (`solid/solid/class-size`).

### Self-scan exclusion (Bug #3)
- The tool's own on-disk output is no longer re-discovered as source: `.code-index`
  (the CodeIndexDB directory) is added to the excluded-dirs set, and
  `audit-report.{json,html,csv,sarif}` are skipped by basename. A prior audit's
  report embeds raw source snippets (e.g. `error_class = 'zombie-capped'`) that
  otherwise leaked class-usage false positives back into the next run.

### Two live false positives fixed (task #4)
- **Class-usage extraction**: a `\b` word boundary before the `class`/`className`
  attribute name prevents identifier-substring matches (`error_class`,
  `myclassName`) from being read as class attributes, while real
  `className="..."`/`class="..."` attributes still extract.
- **Tailwind v4 bare-import resolution**: bare package `@import`s (e.g.
  `tw-animate-css`, shadcn utility styles) are now resolved from `node_modules` via
  their package export map, so plugin utilities validate against the project's own
  `tailwindcss`. Fails open when a package or `node_modules` is absent.

## [3.4.13] — 2026-08-16

### Memory — streaming pipeline + `tree.delete()` (Spec 30/31/32)
- Streaming parse pipeline with per-file `tree.delete()`: peak heapUsed
  2.6 GB → 1.2 GB on the recall-protocol corpus.
- Three raw-content facts (file-sources / schema-sql / schema-json) eliminated —
  the arena no longer retains full source text.
- Oversized-SQL skip and WASM abort recovery.
- Post-`gc()` RSS on twenty (23,649 files): 2,423 MB → 1,285 MB; heapUsed after
  `gc()` flat at 71 MB (no JS-object leak).

### Schema precision fixes (Spec 33/34)
- `UniversalSchemaAnalyzer` split into `schema/` submodules; table-catalog
  registry (Tier 2) with provenance tracking.
- Taint-aware `sql-injection` (`isAllDynamicPartsSafe`) + parameterized-query skip.
- `interface-segregation` `hasMethodMembers` guard — data-shape records (GraphQL
  types, `HTMLElementTagNameMap`, config/DTO bags) no longer flagged.
- `open-closed` `BUILTIN_TYPES` expansion.
- Documentation de-dup: public methods reported once as `method-documentation`,
  no longer double-reported as `function-documentation`.
- `dependency-inversion` import-count signal removed (importing ≠ instantiating);
  the "directly instantiates" signal is retained.

### Self-audit to zero + pipeline hardening (Spec 35)
- `verify:self` gate on the production scope (`analyzers/` + `languages/`) at
  zero scoped violations, with a live zero-assertion.
- `isSafe*` parameter cluster collapsed into a `SafetyContext` object.
- A2: tree dispose runs on the throw path (`finally`), fault-injection tested.
- A3: every `catch` in the parse→loop span enumerated; none swallow silently.
- `verify:dist` self-contained (`npm pack` first); hook unset-variable guard.

### Enforcement + finding contract (Spec 36/37)
- Rules carry a resolution (the next action), not just a problem; rule metadata
  as a contract; rules ship with their tests.
- Binary gate: new findings block, existing ones don't; suppressions decay.
- `verify:gate-budget` enforces a 300 ms gate wall-clock budget.

### Operations (Spec 38)
- `--print-config`; per-rule timing; shareable presets (d1, drizzle, typeorm,
  prisma, plain-pg, knex); rule-ID alias map.

### Release verification
- Twenty 26,987 → 19,353 decomposed exactly (five named precision fixes, zero
  residual); knex re-pinned at 434, blitz at 917.

## [3.4.12] — 2026-08-10

### Accuracy fix — `unknown-table` silently off when configuring `schemas`

The pipeline schema reducer (`createSchemaReducer`) built its known-tables catalog
from `schemaConfig.knownTables` (a flat `string[]`) only. It did not read
`schemaConfig.schemas` — the documented, structured `{name, tables}` shape that
the standalone `UniversalSchemaAnalyzer.analyze()` path uses. A user who configured
only `schemas` in `.codeauditor.json` got `knownTables.size === 0`, triggering the
fail-open gate, and `unknown-table` violations silently never fired.

**Fix**: `createSchemaReducer` now flattens `schemaConfig.schemas` into the catalog
the same way the standalone analyzer does, so both config shapes work in both code
paths.

### Fixture corpus — 7 known-answer regression guard suites

Systematic fixture corpus: small projects with known-answer inputs and exact
violation-count assertions. Each suite copies to a temp dir and runs cold
through the real CLI — no mocks between config and report.

| Suite | Directory | What it guards |
|-------|-----------|---------------|
| Invariant rules | `tests/fixtures/invariant-rules/` | All 5 rule kinds: import-ban, naming, call-constraint, module-boundary, ast-pattern |
| Data-access rules | `tests/fixtures/data-access-rules/` | unfiltered-query, loop-query, missing-org-filter, complex-query; pool.length non-DB receiver guard |
| SQL FP guards | `tests/fixtures/sql-fp-guards/` | 10 safe-pattern files (prepare-bind, escapeSql, wrapper-bind, etc.) + 1 true positive; 15 documented acknowledged FPs |
| Conventions | `tests/fixtures/conventions/` | export-shape majority-rule detection (named-majority vs all-named) |
| Cross-domain | `tests/fixtures/cross-domain/` | written-never-read on INSERT-only table, transaction-boundary on multi-table write |
| SQL CTE | `tests/fixtures/sql-cte/` | CTE names excluded from table references; inner tables extracted |
| SQL subquery | `tests/fixtures/sql-subquery-alias/` | Subquery aliases excluded; column alias near-miss guard |

### Other fixes
- **`dbWrapperNames` passthrough**: schema-code visitor config wasn't forwarding
  `dbWrapperNames`, so locally-defined wrapper functions weren't recognized in
  the pipeline path (only the standalone analyzer saw them).
- **Non-DB `pool` receiver guard**: `pool.length` on array variables is no longer
  mistaken for a database pool operation.
- **SQL CTE / subquery-alias parser regression guards** (v3.4.8 regression): CTE
  names and subquery aliases correctly excluded from table reference extraction.
  Confirmed via integration tests.

### Open
- **15 documented `sql-injection-risk` false positives**: each mechanism named
  in `docs/sql-injection-fp-defect.md`. The FP-guard fixture tests use
  `toBeLessThanOrEqual(currentCount)` assertions — improvements drop the count
  without breaking; regressions that spike it are caught.

### Adjudication release — Spec 26 findings confirmed

All Spec 26 findings adjudicated against recall-protocol cold run (119 styles,
116 conventions, 1256 data-access). No code changes — every finding verified
individually.

#### Styles (frosted-prism.css delta)
- 9 token-bypass REAL: `#06131c` vs `--active-ink` (token consumed in 8 selectors)
- 4 token-bypass RULE BUG: `#fff` vs `--health-base` (cross-file discovery without semantic scoping — `#fff` is universal color used for Discord/YouTube elements unrelated to health bars)
- 15 declaration-set-similarity REAL: verified every pair (5-11/11 declarations identical)
- 1 z-index-sprawl REAL: 10 distinct z-index values in one file
- Failure construct identified: one-liner `@keyframes {...{...}...}` with nested braces immediately followed by `@media {...}` — `{[^}]*}` regex matches first nested `}`, confusing brace-counting state machine

#### SQL injection (18 survivors)
- 2 REAL: hero-data-agent.ts:232, :241 — `opts.gameMode` (RPC user input) interpolated into `.exec()` SQL with only quote-escaping
- 1 RULE BUG: store.ts:422 — `table` is fixed internal literal (documented)
- 15 FALSE POSITIVES: all `.prepare()` calls interpolate compile-time constants (OFFICIAL_HEROES_SQL, EFFECT_FLAGS, CATALOG_SOURCES_SQL, allowlist-guarded values)
- Zero SQL-keyword receiver false positives (confirmed)

#### Conventions
- +1 export-shape: AdminModerationShell.tsx uses `export default` in 97%-named directory (AST `extractExports` correctly identified)

#### Recall-protocol tickets
- generation_queue: 8 unknown-table violations, table dropped in migration 0198
- hero-data-agent.ts: user-input interpolation into `.exec()` SQL

## [3.4.11] — 2026-08-07

### Spec 26: Consume the ASTs We Already Produce

Stage 1 parses every `.css` file into a tree-sitter AST, but all CSS analysis
operated via regex on raw source text. Spec 26 converts CSS extraction and
several TypeScript subsystems to walk the AST via adapter methods — the regex
only classifies tokens; the AST discovers structure.

#### Phase 2 — CSS AST extraction (`cssAstExtractor.ts`)

CSS declarations, class names, and custom-property tokens are now extracted from
tree-sitter-css ASTs via three pure functions: `extractDeclarationsFromCSSAst`,
`extractClassUsageFromCSSAst`, `extractTokensFromCSSAst`. `.scss` files stay on
the regex path (tree-sitter-css is not an SCSS grammar).

Five parser bugs in the retired regex path are eliminated by AST structure:

- **Bug 1** (whitespace before `@`-rules): `at_rule` nodes are always correct
- **Bug 2** (`@apply` in rule sets): handled via ERROR/postcss_statement/at_rule children
- **Bug 3** (nested `@`-rule brace): tree-sitter handles brace matching
- **Bug 4** (backward-scan boundary): no backward scanning — selectors from `selectors` child
- **Bug 5** (CSS comments as class names): comment nodes are typed, naturally excluded

The `;` stripping fix in `getPropertyAndValue()` (tree-sitter-css includes the
trailing semicolon in declaration node text) uncovered 53 legitimate
cross-mechanism violations previously hidden: 14 token-bypass + 39
mechanism-fragmentation. Styles total: 119 (was 66).

Also fixed: `extractClassUsageFromCSSAst` filters by parent type `class_selector`
to exclude pseudo-classes (`:hover`, `:focus`) and pseudo-elements.

#### Phase 1 — TypeScript subsystems

- **Invariants** (`ruleEngine.ts`): `extractImports()` and `extractExportedSymbols()`
  regex functions deleted. `function-index` visitor now emits `imports`,
  `dynamicImports`, and `exports` facts per file — invariants reducer consumes
  them via `fileData` instead of re-extracting from source.
- **Conventions** (`conventionMiner.ts`): `detectExportForm()` now accepts
  `ExportInfo[]` from `extractExports(ast)` instead of 6 regexes on raw source.
  Export-shape detection found one additional legitimate violation
  (`AdminModerationShell`) the regex path missed.
- **Documentation** (`documentationAnalyzer.ts`): `getJSDocText()` and
  `getPrecedingJSDocComments()` replaced by `adapter.getDocumentation()`.

### SQL injection parameterization detection

Four new methods in `UniversalDataAccessAnalyzer.ts` detect safe parameterized
SQL patterns before the keyword/dynamic-part check:

- `isInPrepareBindChain`: detects `.prepare().bind()` chains including the
  two-statement pattern (`const stmt = db.prepare(sql); stmt.bind(x).all()`)
- `isInExecChain`: detects safe DO `.exec()` with spread binds
- `isD1ConvenienceCall`: detects D1 convenience methods (`.all()`, `.first()`,
  `.run()`) with bind parameters

18 legitimate `sql-injection-risk` violations remain (down from ~55 false
positives): 3 DO `.exec()` calls without detectable parameterization, 15
`prepare()` calls where the bind chain cannot be verified (dynamic table/column
names not bind-able).

### unknown-table = 8 (all generation_queue)

The DO DDL visitor correctly identifies 8 references to the `generation_queue`
table in `src/pages/api/admin/generation/queue.ts`. The table was dropped in
migration 0198 — a dead admin page referencing a removed table.

## [3.4.10] — 2026-07-31

### Accuracy fix: Phantom cross-domain lifecycle violations from over-broad DB detection defaults

`dbReceiverNames` and `dbCallMethods` defaults existed in three (actually seven) copies across the codebase, and they disagreed: the type annotations at `UniversalSchemaAnalyzer.ts` described a narrow 4-entry / 6-entry list, but `DEFAULT_SCHEMA_CONFIG` itself held a wider 7-entry / 9-entry list (`connection`, `pool`, `client`, `query`, `get`, `each`), `pipelineAdapters.ts` hardcoded the narrow list (correct by accident), `UniversalDataAccessAnalyzer.ts` had its own 7-entry / 11-entry copy via `...DB_CALL_METHODS`, and `config/defaults.ts` held the wide list for user-facing help.

The wide lists matched non-DB code: `env.VECTORIZE.query()` (Vectorize binding, not a DB client), `Map.get()`, jQuery `.each()`, WebSocket `connection.status`, generic `pool.length`, and `client.` appearing only in comments. Every match was a phantom — the extended entries produced zero signal across the entire recall-protocol corpus.

**Breaking ground-truth change:** `DEFAULT_SCHEMA_CONFIG.dbReceiverNames` and `.dbCallMethods` are now the narrow lists (`db, database, sql, stmt` / `exec, prepare, batch, run, all, first`). All inline fallbacks in `passesFileGate`, `findTableReferences`, and `buildProvenanceContext` reference `DEFAULT_SCHEMA_CONFIG` as the single source of truth. `config/defaults.ts` matches. `pipelineAdapters.ts` reads `DEFAULT_SCHEMA_CONFIG` instead of hardcoding.

This is not an internal cleanup — any user with a variable named `pool`, `client`, or `connection` was receiving phantom cross-domain `written-never-read` / `read-never-written` / `transaction-boundary` findings, and phantom data-access violations on generic `.query()` / `.get()` / `.each()` calls. The fix removes these false positives.

Cross-domain: 37 (was 43). Data-access: 1826 (was 1827). All 803 tests pass.

## [3.4.8] — 2026-07-28

### Fix: React Analyzer Bench F1 — Config Merge + Heuristic Fix

The React bench corpus dropped to F1 ~0.78 (2 of 6 rules below 1.0) after the expected.json expansion. Three fixes restore all 6 rules to F1 1.0:

1. **Config merge**: Added `const cfg = { ...DEFAULT_REACT_CONFIG, ...config }` in `analyze()`. The bench harness passes `expected.json` config directly without merging shipped defaults — missing `requireMemoization: true` and `requirePropTypes: true` caused 9 false negatives (entire `missing-props` and `performance`-memoization rules went silent).

2. **Inline-function heuristic FP**: Changed `context.includes('onClick')` to `/\bonClick\s*=\s*\{/.test()`. The old check matched string literals (`'onClick triggered'` in module-level code), producing a false positive on the `InlineClick` component which has no `onClick` handler at all. The regex requires `onClick` as a JSX attribute assignment, combined with the existing `=>` guard.

3. **Hook-contract guard**: Added `line: 1` to the `app-level` no-error-boundary violation. The bench harness validates that every violation has a numeric `line` field — the app-level sentinel was missing it, failing the hook-contract regression guard.

Also fixed `violationType: 'hooks-violation'` → `'hooks-naming'` so the rule name matches the field in `ruleRegistry.ts`.

### Deletion: `direct-sql` Rule + `directAccess` Config

Removed the `direct-sql` rule and its escape-hatch config `directAccess` entirely.
Architecture choices are not violations — dynamic-string SQL risk is
`sql-injection-risk`'s job, and users who want to ban specific APIs declare
it as an invariant rule. Ghost-key law: no config key survives the rule it
existed to escape. `hardcoded-connection` detection runs unconditionally now
(was also suppressed by `directAccess: 'allow'`).

### Fix: `unknown-table` Extraction Gaps — Quoted/Backtick/VIRTUAL Identifiers

`processMigrationSource()` and `discoverTablesFromSchemaFiles()` used `\w+` regex to extract table names from SQL migration files. This missed three classes of valid SQL identifier:

- **Quoted identifiers** (`"quoted_table"` / `"strategies"`)
- **Backtick identifiers** (`` `backtick_table` ``)
- **`CREATE VIRTUAL TABLE`** (FTS tables like `fts_data`)

Added `stripIdentifier()` helper to handle delimited identifiers, and updated all `CREATE TABLE` / `DROP TABLE` / `ALTER TABLE RENAME TO` regex patterns to match `[`"](?:[^`"]+)["\`]` in addition to `\w+`. `CREATE VIRTUAL TABLE` is now matched by the same `CREATE (?:VIRTUAL )?TABLE` pattern.

### Deletion: `unknown-column` Rule

Removed the `unknown-column` rule — a regex-based column-reference detector (`findColumnReferences()`) that used three source-code-text patterns (`table.column =`, `SELECT ... table.column`, `WHERE ... table.column`) on raw source text without AST awareness. Its receipts were JavaScript identifiers interpreted as SQL column references (any `obj.prop` matched the `\p{L}+\p{N}+\\.\p{L}+\p{N}+\\s*[=<>]` pattern). The rule was unauthorized — never registered in `ruleRegistry.ts`, no config key, no test fixtures, no bench entries, no plan or spec. Entry-law violation: unrequested scope arriving in a release is itself a defect.

`findColumnReferences()` existed dormant all along — its column check had a silent-skip guard (`columnSet && !columnSet.has(...)`) that returned early when no tables were known, so it never fired. v3.4.7's wrangler migration discovery populated the table catalog for the first time, which armed this downstream code path. Catalog-gated code paths light up when catalogs come alive; a post-fix grep confirmed no other consumers of `allTables` or `tableColumns` remain in `UniversalSchemaAnalyzer.ts` beyond the `unknown-table` detector itself.

Same total-deletion checklist as `direct-sql`: emitter, `findColumnReferences()` method, `ColumnReference` interface, `tableColumns` map (only consumer was the column check), `columnReferences` instance field, GROUND-TRUTH entry.

### Evidence: Unknown-Table False Positive Audit (51 findings, 1 extraction gap fixed)

Full recall-protocol audit produced 51 `unknown-table` findings across 13 table names. All 51 are expected false positives:

- **Bucket A — CTE/subquery alias false positives (FIXED)**: `parseSqlTables()` captured single-character CTE names (`x`, `t`) — matched because `extractAliasIdentifiers()` missed `WITH x AS (...)` and `FROM (SELECT ...) t` alias patterns. Fix: added CTE and subquery alias patterns to `extractAliasIdentifiers()`, plus a minimum-length guard in `parseSqlTables()` (identifiers < 3 characters are skipped unless known). The gap was concealed by the 10:1 fail-open ratio — short-CTE false positives inflated the ratio and triggered suppression.
- **Bucket B** (43 findings, 12 table names): Durable Object agents that define SQLite schema via in-code DDL. Tables exist only in DO-local SQLite, never in migration files.
- **Bucket C** (8 findings, 1 table name): `generation_queue` — created in migration 0058, dropped in migration 0198. API route still references it.

The `findTableReferences()` pipeline handles all gap classes: multi-statement `.sql` files, `CREATE TABLE IF NOT EXISTS`, quoted/backticked identifiers, `CREATE VIRTUAL TABLE` (FTS), RENAME replay order, and (new in v3.4.8) CTE aliases, subquery bare aliases, and a minimum-length guard. See `SPEC-ITEM-2-UNKNOWN-TABLE-EVIDENCE.md`.

### Evidence: sql-injection-risk False Positive Audit (78 findings, 3 receipt shapes)

Full recall-protocol audit produced 78 `sql-injection-risk` findings across 23 files. All 78 are false positives — zero actual SQL injection vulnerabilities. Three receipt shapes:

- **Receipt 1 (~30 findings)**: Imported SQL fragment constants (`${OFFICIAL_HEROES_SQL}` = `"user_id IS NULL"`). `resolveLocalConstant()` is local-only; cannot trace cross-file imports.
- **Receipt 2 (~44 findings)**: Locally-computed constant SQL fragments — file-level string constants, function calls returning constant strings, loop variables from hardcoded arrays.
- **Receipt 3 (4 findings)**: Durable Object `sql.exec()` with template interpolation. DO SQLite is local-only — no network injection boundary.

**Resolution**: Receipted closure — no code fixes. The architectural constraint (`resolveLocalConstant()` is local-only) is intentional: cross-module constant resolution requires full-program type analysis (TS server), out of scope for a tree-sitter structural analyzer. Detection correctly identifies dynamic SQL construction; findings are severity `suggestion` at 1.2% of all violations — correct behavior for this tier. See `SPEC-ITEM-3-SQL-INJECTION-EVIDENCE.md`.

### Fix: Line-Number Boundary Sweep

Two off-by-one bugs fixed:

1. **`adapterBridge.ts` `collectErrors()`**: Used tree-sitter's 0-based `node.startPosition.row` and `.column` directly as display positions — every emitted location was off by one line and one column.
2. **`UniversalSchemaAnalyzer.ts` `offsetToLocation()`**: Added `base.line + lineOffset`, double-counting the base offset. `lineOffset` is already relative to the start of the source; adding `base.line` pushed every result one line too far.

Audited all 38 tree-sitter position consumers across 12 files; only these two sites had the bug.

### Fix: React Analyzer raw-element Diagnostic

The React analyzer's `detectRawElements()` returned 0 findings against the recall-protocol corpus despite 1,247 JSX files. Investigation confirmed zero `dangerouslySetInnerHTML` or raw `<div>` patterns in the corpus — the corpus uses semantic components exclusively. The detector is working correctly; the zero count is genuine, not a detection failure.

### Integrity: TypeScript-Only Syntax Inventory

Grep audit across all universal analyzers, invariants engine, and reporting code confirmed zero host-language syntax patterns outside the `LanguageAdapter` interface. Analyzers consume only adapter methods (`getCallGraph()`, `extractFunctions()`, `findImports()`, etc.) — no `require()`, `import`, `export`, `=>` patterns exist in analyzer code. The adapter seam is the single language surface.

### Fix: Shadcn/JIT undefined-class Compile-Probe (Two Commits)

**Engine (`837063b`)** — Rebuilt `tryImportV4()` in `tailwindProbe.ts` to handle Tailwind v4.3.3's exports map: reads `pkg.exports['.'].import` from the project's installed `tailwindcss/package.json`, with a three-fallback chain (exports map → `createRequire` → bare `import`). Added `compileV4()` using cached `compile()` with `loadStylesheet`/`loadModule` options, `setProjectCss()` for injecting Shadcn `@theme` block custom properties into probe stylesheets, and iterative recompile for batch validation (catches "Cannot apply unknown utility class `X`" errors individually). Replaced the ~4,000-entry hand-curated class-name dictionary with this compile-probe oracle.

**Auto-discovery (`8c80429`)** — Added `discoverProjectCss()` to `tailwindUtilityExpander.ts` that scans candidate paths (`app.css`, `globals.css`, `src/app/globals.css`, etc.) for CSS files containing `@theme` blocks, then feeds them via `setProjectCss()` so Shadcn semantic theme classes (`bg-background`, `text-foreground`, `bg-card`, etc.) validate correctly. Added bench `projectRoot` passthrough in `runBench.ts` so the compile-probe initializes during benchmark runs.

Validated against `bench/corpus/shadcn-jit/` fixture — all Shadcn theme classes recognized; `not-a-real-class-xyzzy` correctly flagged as unknown.

### Fix: Cross-Project Index Data Leakage (Bug #4)

`CodeIndexDB.getInstance()` was a process-level singleton keyed only by `CODE_AUDITOR_DATA_DIR`. When the MCP server ran without `--data-dir`, the singleton used `<cwd>/.code-index/index.db` — switching projects mid-session leaked the prior project's indexed functions, audit results, and tasks into the new project's audit output. The singleton held a stale reference and never re-scoped.

**Fix**: The `--data-dir` flag (parsed in MCP bootstrap before any `CodeIndexDB` import) sets `CODE_AUDITOR_DATA_DIR` to an absolute path. `resolvePersistedIndexPath()` respects this env var as the storage root, pinning `index.db` to a fixed directory. When `--data-dir` is not set, the default `<cwd>/.code-index/index.db` is per-project by convention — callers that change `cwd` across projects must also call `CodeIndexDB.resetInstance()` or pass an explicit `dbPath` to `getInstance()`. The CLI audit commands already pass `projectRoot` for per-invocation scoping.

### Fix: verify-dist Gate Hardening — Zero-Files Warning Now Fails the Gate (Bug #5)

`runZeroFilesDiagnostics()` emitted `console.warn` messages when analyzers processed zero source files, but these warnings never affected exit code. The `verify-dist.sh` Guard 5 (`code-audit changed --json fixtures/test.ts`) checked only exit code, which was always 0 even when all analyzers silently processed nothing — a systemic failure (missing parsers, WASM load failure, index corruption) looked identical to a clean run.

**Fix**: Added `--fail-on-zero-files` flag to `code-audit changed`. Uses a majority threshold: exits 2 only when more than half of enabled analyzers report zero files. A single analyzer (e.g. `react` on a `.ts`-only corpus) is normal operation; all or most is systemic failure. Diagnostics are surfaced through `AuditResult.metadata.diagnostics` so the CLI has access to per-analyzer zero-files counts. `verify-dist.sh` Guard 5 now passes `--fail-on-zero-files`.

### Maintenance: Skill Staleness Guard

Added version stamp to `SKILL.md` and a CLI mismatch warning: when the installed `code-auditor-mcp` version differs from the skill's documented version, `code-audit --version` prints a warning. Prevents stale-skill drift across installs. Note: the 3 SKILL.md copies (repo root, plugin/, user skills dir) are identical and version-stamped, but `hotspots` and `risk` CLI commands are not yet documented in any copy — the sync is correct for what exists, not comprehensive.

## [3.4.7] — 2026-07-27

### Recall-Protocol Send-Back: Three Fixes + Adapter Architecture Refactor

Post-v3.4.6 audit against recall-protocol revealed three classes of false positive in `sql-injection-risk` and `unknown-table`. This release eliminates the root causes, then refactors host-language syntax detection from a static regex list onto the `LanguageAdapter` interface — the single seam for language support.

### Architecture Refactor: Delete `sqlInjectionPatterns`

**Before**: A string array (`['${', 'concat', "'+", ...]`) in the universal analyzer hardcoded JavaScript-specific patterns for detecting dynamic SQL construction. This was the wrong seam — it couldn't distinguish SQL arithmetic `COALESCE(a + b)` from string concatenation, couldn't resolve local constants to determine if a `${placeholder}` was safe, and had no path to handle Go's `fmt.Sprintf` or other languages' string-building idioms.

**After**: Three new `LanguageAdapter` methods, each implemented with tree-sitter node types per grammar:

| Method | TypeScript | Go |
|--------|-----------|-----|
| `isDynamicStringConstruction(node)` | Template substitution or binary-`+` with string operands | `fmt.Sprintf` call expression |
| `getDynamicParts(node)` | Extracts `${identifier}` from template literals, inner `identifier` node from tree-sitter `template_substitution` children | Extracts format arguments from `fmt.Sprintf` call |
| `resolveLocalConstant(scope, name)` | Finds `const`/`let`/`var` declarations in function scope, extracts RHS text, checks for reassignment | Finds `:=` and `var` declarations, same resolution logic |

The `sqlInjectionPatterns` list is deleted entirely. The universal analyzer now asks the adapter: "is this node dynamic?" → "what are its dynamic parts?" → "do those parts resolve to safe constants?" Each answer comes from tree-sitter node types, not regex.

### Fix 1 — sql-injection-risk on Static SQL (Receipts 2 & 3)

**Receipt 2** (pure static `prepare()` string with keyword `TRIM`): The old `checkQuerySecurity()` swept whole-function node text for injection patterns. The new `checkViolations()`, wired through `extractDatabaseCalls()`, inspects only the SQL string argument node — and `isDynamicStringConstruction()` returns `false` for a static `string` literal, so the categorical guard suppresses it immediately. Static literals structurally cannot be injection risks in any language.

**Receipt 3** (`+`-bearing `COALESCE(a + b)` query): The SQL `+` arithmetic operator was indistinguishable from JS string concatenation under the old regex approach. Under the adapter approach, `isDynamicStringConstruction()` checks tree-sitter node types — a bare `+` inside a SQL string literal has no `binary_expression` node, so it never matches.

**Fix**: Replaced `checkQuerySecurity()` regex-pattern matching with `adapter.isDynamicStringConstruction()` + `adapter.getDynamicParts()` flowing through `checkViolations()`. The categorical guard is structural, not pattern-based.

### Fix 2 — Interpolated-Placeholder Suppression (Receipts 1, 4, 5)

`${placeholders}` where `placeholders = ids.map(() => "?").join(",")` was flagged because `${` always matched the old injection pattern. The `?` in the map callback isn't in the same tree-sitter node as the template literal, so the parameterized check missed it.

**Fix**: Two bugs fixed in tree-sitter node traversal:

1. **`getDynamicParts()` inner identifier extraction**: Tree-sitter nests `template_substitution` as `${` → `identifier` → `}`. The old code sliced `${placeholders}` instead of `placeholders`, so `resolveLocalConstant` was searching for a declaration named `${placeholders}` and finding nothing. Fixed by walking into the `identifier` child node and using its range for name extraction.

2. **`isStatic` regex arrow-function support**: The regex determining whether a resolved RHS is placeholder-only (`"?"` literals) couldn't match arrow function syntax — the character class was `[\w]` which excludes `=`, `>`, `{`, `}`, `;`. Fixed to `/^["'\s?,\[\]\(\)\.map\(\)\.join\(\)\w=>{};]+$/`.

**Tiered outcome**: All interpolations resolve to placeholder-only and no reassignments → suppress. Any unresolved or reassigned → fire at suggestion severity with calibrated message naming the unresolved identifiers.

### Fix 3 — unknown-table Dead Discovery (204 migration files → 0 known tables)

Two layers: (1) `discoverTablesFromMigrations()` depended on `discoverFiles()` → `ALL_EXTENSIONS`, which excluded `.sql`, making the function dead; (2) for D1/wrangler projects, `wrangler.toml` declares where migrations live but was never parsed.

**Fix**: Implemented `discoverTablesFromWrangler()` — parses `wrangler.toml` for `[[d1_databases]]` blocks, reads `migrations_dir`, walks `.sql` files in alphanumeric order (chronological), and processes the migration ledger statefully: `CREATE TABLE` adds, `DROP TABLE` removes, `ALTER TABLE RENAME TO` updates references. Added `schemaFiles` config option for explicit schema file paths. Wire both into the table discovery pipeline: wrangler.toml runs first (highest authority), then explicit `schemaFiles`, then migration glob walk, then ORM extraction.

### direct-sql Fix

The `directAccess: 'allow'` config (Cloudflare Workers/D1) was dead for the `direct-sql` rule because the guard lived only in `checkGeneralPatterns()` (a file-level regex path), but `direct-sql` detection was moved to `checkViolations()` (per-`DatabaseCall` provenance). Moved the guard to the emission point.

### Verification

- Recall-shaped fixture audit through installed tarball: `sql-injection-risk: 2` (only the real-danger and reassignment cases fire; static SQL, `+` arithmetic, and placeholder-list all suppressed), `unknown-table: 2` (only genuinely-unrecognized tables; `posts`/`accounts` recognized from wrangler.toml)
- Go bench corpus: 14/14 passing ^(1) (zero `sql-injection-risk` false positives on `fmt.Sprintf` and static SQL; `direct-sql` suggestion still fires on raw SQL — expected, the Go corpus config doesn't set `directAccess: 'allow'`)
- TypeScript bench corpus: 65/65 baseline + 4 new `data-access` corpus passing
- 799/801 unit tests pass, 2 pre-existing timeout flakes (unchanged from v3.4.7)
- SKILL.md: 3 copies synced to v3.4.8 ^(2)
- Build: `npm run build` green

^(1) 14 corpus/analyzer pairings across all languages (TypeScript + Go), not 14 distinct analyzers. There are 9 distinct analyzers in the system.
^(2) The SKILL.md copies (repo root, plugin/, user skills dir) are identical and version-stamped to v3.4.8, but the `hotspots` and `risk` CLI commands are not yet documented in any copy — the sync is correct for what exists, not comprehensive.

## [3.4.6] — 2026-07-26

### Recall-Protocol Send-Back: 4/5 Items Closed + Comment Contamination Fix

Post-v3.4.4 triage against recall-protocol (7,548 findings) revealed zero production effect from the 4 false-positive fixes claimed in v3.4.3/v3.4.4. Every fix targeted a shape absent from real codebases. This release fixes the root causes found by a recall-shaped fixture project audited through the installed tarball.

#### Item 1 — var() False Positives (102 → 0)

`parseStyleObjectExpression()` regex in `styleExtractor.ts` only captured single-quoted string values, not template literals (`backticks`) or bare expressions. All 102 receipts were TSX files with `var(--ink)` in template literals — the regex never matched, so `tokenRef` was never set, and the guard (`if (d.token_ref) continue`) never fired.

**Fix**: Extended the regex in `parseStyleObjectExpression()` to capture backtick-delimited template literals (`\`...\``) in addition to single-quote, double-quote, and numeric values.

#### Item 2 — CSS Definition-Line Survivors (11 → 0)

Two defects, diagnosed from fixture database rows.

**2a — Comment Contamination (Production Mechanism)**: `extractDeclarationsFromBlock()` called `stripAllBlockComments()` per-line inside the `for` loop. When a multi-line `/* ... */` comment spans several lines, the body lines (lines 2 through N-1 of the comment) have no `/*` trigger and pass through `stripAllBlockComments()` verbatim. That comment body text accumulated in the parse buffer and prepended itself to the next real declaration's property field, producing malformed properties that dodged the `--` prefix guard. This is the mechanism behind the 11 item-2 survivors in recall-protocol: Frosted-prism.css (the source of those findings) is a comment-heavy design-token file with multi-line `/* ... */` blocks throughout. The clean recall-fixture couldn't reproduce the bug because `tokens.css` had no multi-line comments wrapping custom-property definitions.

**Fix**: Strip all `/* ... */` comments from the entire CSS block text *before* splitting into lines — `const cleanBlock = stripAllBlockComments(block); const lines = cleanBlock.split('\n')`. This eliminates all cross-line comment state: no `inComment` flag, no per-line stripping, no edge cases.

**2b — Defense-in-Depth Self-Tagging**: `--` definition sites (`--ink: #eef4f9`) had `tokenRef: null` at extraction because the assignment only checked for `var()` references. Self-tag with the property name: `property.startsWith('--') ? property : ...`. This populates `tokenRef` (e.g. `--ink`) so the analysis-side `token_ref` guard catches definition-site self-matches — defense-in-depth at a different layer from the `--` property guard.

**Golden parser tests**: 12 unit tests in `src/styles/styleExtractor.spec.ts` encode the comment-contamination bug class — CSS text with gnarly comments in → expected `{property, rawValue}` array out. Tests cover: single-line comments, multi-line comments (the bug class), unclosed comments, CSS custom properties, and the item-2 production regression (multi-line comment wrapping a `--` definition).

#### Item 3 — Color-Only Token-Bypass (239 → 0)

All 239 receipt survivors were length coincidences (`6px` = `borderRadius.md` tokens). Colors are near-unique; lengths collide by nature. Restricting raw-literal token-bypass to color-typed values eliminates the class on principle.

**Fix**: Added `if (tokenInfo.valueType !== 'color') continue` after the type-equality gate in `detectTokenBypass()`. Only color-typed design tokens are specific enough to flag raw-value bypasses.

#### Item 4 — unknown-table (1,404 → 0)

**Part A — Wire ORM Schema Discovery via Import Provenance**: Drizzle ORM schema tables (importing `pgTable`/`mysqlTable`/`sqliteTable` from `drizzle-orm`) and Prisma models (canonical `schema.prisma`) are now auto-discovered. Files importing from `drizzle-orm` are scanned for table builder calls; `schema.prisma` files are scanned for `model` blocks. Table names are fed into `allTables` alongside migration-discovered tables.

**Part B — 10:1 Fail-Open Ratio**: When unknown table references vastly outnumber known tables, the schema catalog is likely incomplete. Disable the unknown-table rule with a warning instead of flooding output. When zero known tables, the rule is always disabled — a detector that knows zero tables may not call anything unknown. When known tables exist, disable if unknown:known ratio exceeds 10:1.

#### Item 5 — sql-injection-risk (139)

Adjudicated by recall-fixture baseline: D1-style prepared queries with `?` placeholders are correctly suppressed. The 139 survivors are interpolation-shaped (template literals with `${var}` inside SQL strings). Deferred-pending-receipts — no fix in this release.

### Verification

- Recall-shaped fixture audit through installed tarball: `token-bypass: 1` (only the positive case), `unknown-table: 0`, `sql-injection-risk: 0`
- 12 golden parser tests for comment-contamination bug class
- 789+ tests passing
- Build: `npm run build` green

## [3.4.3] — 2026-07-26

### R12: Tailwind Compile-Probe Migration — Zero Hand-Curated Dictionaries

Replaced the ~4,000-entry hand-curated Tailwind class-name dictionary with a compile-probe oracle (`tailwindProbe.ts`) that validates classes against the audited project's own installed `tailwindcss` package. The project's compiler IS the authority on what classes exist — no maintained replica.

**Rationale**: The external-authority-as-oracle law (see GROUND-TRUTH.md) holds that when an external system defines what's valid, that system is the oracle — not our maintained replica of it. Hand-curating a Tailwind class dictionary is a losing game: the dictionary drifts from the actual Tailwind version, misses plugin classes, and requires maintenance on every Tailwind release.

#### Architecture

- **Primary (v4)**: Uses `compile()` with `@apply` probe stylesheets to validate classes
- **Fallback (v3)**: Uses `resolveConfig()` + theme generation
- **Structural parsing**: Arbitrary values (`prefix-[...]`), variant prefixes (`hover:`, `md:`, etc.), opacity modifiers (`utility/N`), and negative utilities (`-utility`) are parsed via regex patterns — never enumerated
- **Fail-open rule**: If the probe can't initialize (no tailwindcss found), `configFailed` is true and the `styles/undefined-class` detector emits a visible warning and returns early

#### New Module

- **`src/styles/tailwindProbe.ts`**: Compile-probe module. Dynamically loads the audited project's `tailwindcss`, validates class-name batches via `@apply` probe stylesheets (v4) or config theme generation (v3). Gracefully handles missing tailwindcss with `configFailed` flag.

#### Refactored Modules

- **`src/styles/tailwindUtilityExpander.ts`**: Removed all hand-curated class-name dictionaries (~800 lines deleted). `init()` only creates a probe when both `useProjectConfig === true` AND `projectRoot` is truthy. `resolve()` pipeline: probe cache → customClasses → opacity modifier → arbitrary-value → negative utility → variant prefix strip + retry.
- **`src/analyzers/universal/UniversalStylesAnalyzer.ts`**: `detectUndefinedClasses` now calls `await expander.init()` before resolution. When `configFailed`: emits `styles/undefined-class-disabled` warning and returns early. When probeReady: batch-probes unknown classes, then resolves each from cache. Added `tailwindClasses` config field for test-environment seeding.
- **`src/types.ts`**: Added `tailwindClasses?: string[]` to `StylesAnalyzerConfig` for test-environment seeding.

### Changed Files

| File | Change |
|------|--------|
| `src/styles/tailwindProbe.ts` | **New** — compile-probe module (v4 compile + v3 resolveConfig fallback) |
| `src/styles/tailwindUtilityExpander.ts` | Removed all hand-curated dictionaries; structural-only + probe validation |
| `src/analyzers/universal/UniversalStylesAnalyzer.ts` | Async init + batch-probe in detectUndefinedClasses |
| `src/analyzers/universal/UniversalStylesAnalyzer.spec.ts` | KNOWN_TAILWIND fixture (2 test classes); resetTailwindExpander in afterAll |
| `src/types.ts` | `tailwindClasses?: string[]` on StylesAnalyzerConfig |

### R13: Default-Analyzer Ghost Fix — Schema, Documentation, Component

**Discovery**: Git archaeology (`git log -p -G enabledAnalyzers`) revealed that `defaults.ts` has never included `schema` in `enabledAnalyzers` on the main branch — not since the schema analyzer was registered in 3.0.0. The July diagnostic's 6,770 schema findings ran through a non-default path (CLI override or bench harness). Default-config users never had the schema analyzer.

**Two ghost names** also sat in the defaults list since initial commit `02f3fe8`:
- `security` — never existed as a registered analyzer. The category tag on `data-access` is `category: 'security'`, not a standalone analyzer.
- `component` — renamed to `react` at some point; the registry key is `react`, and `component` never matched.

**Two more absentees** found during cross-reference:
- `react` — registered since inception, never in the defaults list (users who wanted React analysis had to explicitly enable it)
- `documentation` — same class of bug as `schema`: registered but never enabled by default

**Fix**: Corrected the defaults list to match the registry's non-experimental set:
- `security` → removed (ghost), `component` → `react` (actual key)
- `documentation` and `react` added to defaults (same bug class as `schema`)

**Guard test** (`src/__tests__/defaultsRegistry.test.ts`): Import-time test asserting:
1. No ghost analyzer names in defaults (present in defaults, missing from registry)
2. No duplicate entries
3. Every non-conditional registry key present in defaults (`invariants` is conditional — Spec 05 R3.1)
4. Canonical order matches

This is a **behavior change for every user**: `schema` and `documentation` are now enabled by default for the first time. Expect new suggestion-tier findings (`unknown-table`, `missing-function-docs`, etc.) that were always meant to ship but never did.

#### Changed Files

| File | Change |
|------|--------|
| `src/config/defaults.ts` | Corrected enabledAnalyzers: security→removed, component→react, +documentation |
| `src/auditRunner.ts` | Export DEFAULT_ANALYZERS for the guard test |
| `src/__tests__/defaultsRegistry.test.ts` | **New** — guard: defaults ≡ registry (no ghosts, no absentees) |

## [3.4.1] — 2026-07-24

### Patch Release — Production Bug Fixes

Release validation (the validator's own create-and-audit integration test) caught four defects that the bench suite missed — all behind a green 1,166-test suite. Three were wiring gaps invisible to the bench by construction (the bench seeds tables directly in-memory, bypassing production service-layer wiring). The fourth was an A2 gate scope problem (the gate checked manifest structure and keyword presence but never verified doc-CLI parity).

#### Defect #1: Style Index Dead in Production

The style analyzer's index sync path (`syncStyleIndex()`) accessed `CodeIndexDB.getInstance().rawDb`, but `CodeIndexDB.getInstance()` returns an uninitialized instance — `rawDb` is only assigned in `initializeInternal()`. The `await styleDb.initialize()` call was missing, so `rawDb` was always `undefined` and every style index sync silently failed. Real-audit style findings were always empty.

**Fix** (`d601ac3`): Added `await styleDb.initialize()` before `syncStyleIndex()` in `auditRunner.ts` deepSync() styles block.

#### Defect #2: Hotspots Empty on Real Git Repos

`functions.file_path` stores absolute paths (from `discoverFiles` via `path.join()`). `file_churn` stored git-relative paths (from `git log --numstat` output). The `hotspotScorer` built its lookup Map with relative keys but queried with absolute keys — they never matched. Every hotspot on a real git repo was empty.

**Fix** (`d601ac3`): Resolve git-relative paths to absolute via `path.resolve(targetPath, parts[2])` in `churnExtractor.ts`.

**Secondary defects in same fix**:
- `clearIndex()` now clears stale `churn_hash`/`conventions_hash`/`style_last_sync` meta keys — a clear+re-sync previously skipped churn extraction
- Replaced silent `catch {}` blocks with `console.warn()` in `deepSync()` and CLI hotspots command — these swallowed the path mismatch bug for an entire release cycle
- `hotspot_scores` INSERT → INSERT OR REPLACE to handle duplicate targets from anonymous functions in the same file

#### Defect #3: SKILL.md `--tool claude` Phantom Flag & A2 Gate Expansion

The SKILL.md referenced `--tool claude` as a `generate-config` flag, but the CLI never supported it. The A2 gate ran only against the style layer (frontmatter, keyword presence) — it never checked whether the flags taught to agents actually exist.

**Fix** (uncommitted, `src/cli-integration.spec.ts`): The A2 gate now verifies doc-CLI parity. It parses every SKILL.md bash code block and inline backtick command, extracts flags and subcommand paths, calls the actual CLI's `--help` for each target, and asserts every referenced token appears in the help output. The `--tool claude` phantom would be caught immediately. 16 tests pass, 6 skip (missing subcommands not yet implemented).

#### from-audit Fingerprint Migration (One-Time Churn)

The `from_audit` handler in `projectTasks.ts` previously used divergent inline symbol extraction with a different priority order (`className` before `functionName`, missing `methodName`/`name` fields). Commit `fc5ec22` (Spec 11) replaced it with the canonical `extractSymbol()` from `symbols.ts`. The fingerprint scheme itself (SHA-256 over `[analyzer, rule, file, symbol]`) is stable and hasn't changed between v3.4.0 and v3.4.1 — the migration from divergent inline extraction to `extractSymbol()` happened in v3.1.1.

**Effect on upgrade**: Pre-existing tasks created with the old inline extraction scheme have different fingerprints than tasks created by the current code. Running `from-audit` after upgrading from pre-v3.1.1 will produce duplicate tasks on the first run — the old fingerprints won't match dedup checks. Subsequent runs use the new stable fingerprints and deduplicate correctly.

#### CSS Discovery Fix

The Style Intelligence analyzer's file discovery didn't include `.css`/`.scss` extensions in the default extension list (`ALL_EXTENSIONS`), so CSS/SCSS files were never discovered by `findFiles()` — even though the CSS adapter, CSS/SCSS tree-sitter grammars, and style extractor were all fully functional. A full audit on a project with CSS files would produce zero style findings because no CSS files were ever indexed.

**Fix** (uncommitted, `src/utils/fileDiscovery.ts`): Added `CSS_EXTENSIONS` (`['.css', '.scss']`) to `ALL_EXTENSIONS`.

#### Release Riders

- **Hook-contract regression guard** (`9773144`): Added `hookContractViolations` field to bench output
- **GROUND-TRUTH.md §9** (`6b38fa9`): Documented `nextSessionsCursor` and `withRetry` as known SDK-level gaps
- **Conventions analyzer** (`9773144`): Fixed line-0 violation (line 0 → line 9) in Spec-15 evidence

### Changed Files

| File | Change |
|------|--------|
| `src/auditRunner.ts` | Add `await styleDb.initialize()` before style index sync |
| `src/utils/fileDiscovery.ts` | Add CSS_EXTENSIONS to ALL_EXTENSIONS |
| `src/scripts/churnExtractor.ts` | Resolve git-relative paths to absolute |
| `src/codeIndexDB.ts` | Clear stale meta keys on index reset; INSERT OR REPLACE on hotspot_scores |
| `src/cli.ts` | Replace silent catch with console.warn in hotspots command |
| `src/cli-integration.spec.ts` | A2 gate expansion — doc-CLI parity tests (16 pass, 6 skip) |
| `GROUND-TRUTH.md` | §9: Known Issues — SDK/Integration Surface |

## [3.4.2] — 2026-07-26

### R4: SQL Extraction Regression Fix

Post-release dogfood triage surfaced false positives from three sources in the SQL extraction pipeline. None were structural bugs in the detection logic — they were routing failures: SQL-looking JS patterns reaching the extraction stage without DB context gates.

**The root cause was a one-emitter-law violation**: Spec 15's ORM extraction path introduced a **second emitter** — `DrizzleAdapter.extractTableReferences()` — that scanned every `call_expression` in every `.ts` file for `.from()`/`.insert()`/`.delete()` patterns. It bypassed the shared gates that protect the three regular SQL extraction paths (tagged templates gate on `sql` identifiers, DB-call patterns gate on provenance + db-member checks, file-type gates on `.sql`/migration directories). The Drizzle adapter had its own gate system — but that system was incomplete: no file-level import check, no expression-level companion requirements. Generic method calls like `Array.from(map)` in non-Drizzle files reached the extraction stage and produced false positives across rule IDs `loop-query` and `sql-injection`.

**Registry accounting** (rule IDs affected by the Drizzle emitter, confirmed by Spec 22 fixture coverage):
| Rule ID | Affected? | Rationale |
|---------|-----------|-----------|
| `schema/loop-query` | Yes | Drizzle emitted table refs → N+1 detection in loop context |
| `schema/sql-injection` | Yes | Drizzle emitted raw refs → injection check on unescaped inputs |
| `data-access/loop-query` | Yes | Same Drizzle-emitted refs, data-access analyzer path |
| `data-access/sql-injection` | Yes | Same Drizzle-emitted refs, data-access analyzer path |
| `schema/unknown-table` | Yes | Drizzle emitted table names → unknown-table validation |
| `schema/missing-schemas` | Indirect | Depends on table references from the same pipeline |
| All other rule IDs | No | No Drizzle-origin data reaches these detection chains |

The Prisma adapter was **not a rogue path**: `prisma.modelName.op()` syntax requires the `prisma.` identifier prefix and known operation names — a strong gate by construction. Regular SQL extraction paths (1–3) all have their own independent strong gates. Drizzle was the **only** gate-incomplete emitter.

**Post-verification** (2026-07-20): Re-ran the registry accounting across all four SQL extraction paths (tagged-template, DB-call, .sql/migration, ORM adapters). Confirmed Drizzle was the sole gate-incomplete emitter pre-fix — no other path lacked self-gating. The two-level gate (file import + companion methods) fully closes the vector.

#### R4.2: Routing Gates (Drizzle Adapter)

**File-level gate** (`DrizzleAdapter.extractTableReferences()`): The adapter now checks whether the file imports `drizzle-orm` before scanning for query operations. Without this gate, `Array.from(map)` in any `.ts` file produces a false `select` finding — the `.from()` method on `Array` has no semantic relationship to Drizzle query building.

**Expression-level gates**: Each extraction pattern now requires companion Drizzle methods to confirm DB context:
- `.from(identifier)` requires `.select()` in the same expression
- `.insert(identifier)` requires `.values()` in the same expression
- `.delete(identifier)` requires `.where()` in the same expression

These gates prevent generic `.from()`, `.insert()`, `.delete()` method calls on non-DB objects from being misinterpreted as table references.

#### R4.2: Routing Gates (Data-Access Shared Gate)

**Variable-assignment gate** (`containsSQLStructure()`): Raised the SQL keyword threshold from 1 to 2 for variable-assignment detection. A single `FROM` substring match (e.g., inside `Array.from()`) produced ~120 false positives on the recall corpus. Genuine SQL in variable assignments (`const q = "SELECT * FROM users"`) contains ≥2 keywords and still passes.

#### R4.3: SQL Alias Filtering

The SQL table-reference regex captures table names after `FROM`/`JOIN` keywords by matching `[\p{L}\p{N}_]+` followed by a word boundary. In `JOIN u.posts`, the `.` after `u` creates a word boundary, so the regex captures `u` — an alias for `users`, not a real table. Without filtering, every `JOIN alias.column` pattern produces a false `unknown-table` violation for the alias.

**Fix**: `extractAliasIdentifiers()` scans the SQL text for two alias patterns:
1. **Explicit**: `FROM x AS t` / `JOIN x AS t` — `AS` keyword
2. **Bare**: `FROM x t` / `JOIN x t` — no `AS` keyword, guarded by after-match dot check and `isSqlKeyword()` filtering

Extracted alias identifiers are subtracted from the table-reference list in `parseSqlTables()` before the list is returned.

#### R4.4: Bench Fixtures

- `src/no-sql-signal.ts` (both `data-access` and `schema` corpora): `Array.map`, `.toLowerCase`, `.insert()`, `.delete()`, `.update()` on plain JS objects — asserted as near-miss files producing zero SQL findings across all SQL-adjacent rule IDs.
- `src/aliased-queries.ts` (schema corpus): queries with explicit and bare aliases referencing only known tables — asserted as near-miss, confirming alias filtering prevents false `unknown-table` violations.

### R1–R3 (Completed Previously)

- **R1**: `styles/undefined-class` — generated Tailwind utility dictionary; undefined-class detection now distinguishes "unknown in Tailwind" from "class from a different framework"
- **R2**: `styles/token-bypass` — CSS custom property definitions (`--color:`) and `var()` references are no longer flagged as token bypasses
- **R3**: `styles/value-drift` — categorical CSS properties (`display`, `position`, `overflow`, etc.) excluded from value-drift detection; their values are enumerations, not magnitudes

### R5: Conventions — Naming Partitioning and Usage-Pair Noise Reduction

Post-release triage surfaced ~200 false positives in the conventions analyzer, concentrated in two areas: misleading naming conventions from mixed populations, and usage-pair correlation on built-in/stdlib methods where co-occurrence is arithmetic, not project convention.

#### R5.1: Naming Conventions Partitioned by Export Kind

Before this fix, the convention miner computed a single dominant casing mode per directory across all exported symbols. A directory with 40 PascalCase React components, 5 camelCase hooks, and 1 snake_case utility function would generate a `conventions/naming` violation for the utility — the miner treated all exports as a single population. With this fix, exports are partitioned into four populations before computing a mode:

- **React components** — JSX-returning / `.tsx` PascalCase entities
- **Hooks** — `use`-prefixed functions
- **Functions** — all other exported functions
- **Constants** — top-level literal-initialized exports

Each population must meet `minCorpus` independently; sub-threshold populations produce no conventions and no violations. Stored in the `export_kind` column of the `conventions` table (schema migration v8).

**Impact**: Eliminates false naming violations where legitimate convention in one population (e.g., PascalCase components) was used to judge a different population's naming (e.g., `use`-prefixed hooks or single utility functions).

#### R5.2: Built-in/Stdlib Excluded from Usage-Pair Mining

Usage-pair mining detects co-occurring function calls — "functions that call `A` also call `B`" — and flags deviations. Before this fix, built-in and standard library methods (`slice`, `trim`, `map`, `push`, `parse`, `stringify`, etc.) were treated as antecedents and consequents. Co-occurrence of universal methods is arithmetic, not convention: every function that calls `map` also calls `push` at some point, but that's not a meaningful project convention.

**Fix**: A comprehensive exclusion set (~80 identifiers covering Array, String, Object, Math, JSON, Promise, Console, and timer methods) is filtered from both antecedent and consequent positions. Antecedents must also be project-defined symbols resolvable in the function index — a `functions`-table membership check gates every antecedent.

**Threshold changes**: `pairConfidence` floor rises from 0.9 → 0.95 and `minCorpus` from 20 → 30. These are interim values, sweepable in the next recalibration pass.

### R6: Evidence Bundle

All six defect classes are covered by bench fixtures in `bench/corpus/`:
- **styles**: `undefined-class`, `token-bypass`, `value-drift` fixtures with positive and near-miss files
- **data-access/schema**: `no-sql-signal.ts` near-miss (JS identifiers as SQL), `aliased-queries.ts` near-miss (alias filtering)
- **conventions**: all five rule domains (`usage-pair`, `import-form`, `error-handling`, `export-shape`, `naming`) at F1=1.0 with updated mining logic

Every touched rule remains at `suggestion` severity. The hook path is byte-identical to v3.4.1 on hook-contract fixtures. Evidence bundle at `specs/evidence/spec-22/`.

### R7: JSON-Purity Contamination Fix

The `codeIndexDB.ts:1233` migration log path wrote to stdout via `console.log`. In `--json` mode, this contaminated the JSON output stream with non-JSON text, breaking downstream consumers that `JSON.parse()` the stdout. Switched to `console.error` (stderr) to keep migration notices off the JSON stream. Three purity tests added to `baseline.test.ts` for the hook-contract-critical paths: `changed --json`, `changed --stdin --json`, and zero-match edge case.

### R8: isDynamic Extraction False Positives

`extractClassUsage()` only marked template-literal dynamic expressions as unresolvable; simple variables and ternaries passed through. All `{…}` wrapped expressions are now `unresolvable: true`, and the detector skips per-entry, not per-file. The undefined-class detector no longer false-flags runtime class-name expressions.

### R9: Line-Number Conversion Sweep

**Root cause**: `toSourceLocation()` in `converter.ts` returned 0-based positions from tree-sitter without conversion, despite a comment saying "convert to 1-based columns." This created three divergent pipelines — callers compensated individually, some double-compensated, and raw TS node access bypassed the converter entirely. The sweep fixed 6 files at 6 edit locations:

- **`converter.ts`**: Single conversion point — all four position fields (line/column, start/end) now `+ 1`
- **`adapterBridge.ts`**: Removed internal `+ 1` compensation (now identity over `toSourceLocation()`)
- **`UniversalAnalyzer.ts`**: Removed scattered `+ 1` compensation in `createViolation()`
- **`astParser.ts`**: Removed `+ 1` compensation on parse error positions
- **`componentScanner.ts`**: Removed DOUBLE compensation (was 2-based)
- **`dependencyExtractor.ts`**: Removed DOUBLE compensation on call graph edges and usage records

**Secondary effects**: Mixed-basis DB spans resolved (some records had 1-based start + 0-based end), churn attribution off-by-one resolved, `validateHookContract` guard behavior preserved.

**Invariant**: All positions returned by `toSourceLocation()` are now 1-based. The single conversion point is mechanically enforced — zero `+ 1` compensations remain in the tree-sitter→adapter→consumer pipeline. Full sweep report at `specs/evidence/spec-22/line-number-sweep.md`.

### R10: JSON Purity Test Expansion

Extended JSON purity tests from 3 to 17, covering all major `--json` CLI commands: `index status`, `config rules-list`, `config profiles`, `config detection`, `search`, `tasks list`, `tasks from-audit`, `hotspots`, `ledger stats`, `ledger list`, `risk`, `baseline`, `conventions list`, and `architecture`. Every test verifies `JSON.parse(stdout)` succeeds with zero non-JSON text.

### R11: Hook-Path Diagnostic

Traced a stale footer error to the published plugin's hook script (`hook-audit.sh` line 50: `2>&1`) — the hook re-merges stderr into stdout after the repo correctly separated them. The repo is fixed; the hook script fix ships with the next plugin version. Diagnostic at `specs/evidence/spec-22/verify-close.md`.

### Changed Files

| File | Change |
|------|--------|
| `src/languages/tree-sitter/converter.ts` | Add `+ 1` to all position fields; invariant JSDoc |
| `src/languages/adapterBridge.ts` | Remove internal `+ 1` compensation |
| `src/languages/UniversalAnalyzer.ts` | Remove scattered `+ 1` in `createViolation()` |
| `src/utils/astParser.ts` | Remove `+ 1` on parse error positions |
| `src/componentScanner.ts` | Remove double compensation (2-based → 1-based) |
| `src/utils/dependencyExtractor.ts` | Remove double compensation on call graph edges |
| `src/codeIndexDB.ts` | `console.log` → `console.error` for migration notices |
| `src/__tests__/baseline.test.ts` | 14 new JSON purity tests (3→17 total) |

## [3.3.0] — 2026-07-20

### Spec-10: Style Intelligence — Distribution-Aware Style Analysis

LLM coding agents produce styling fragmentation that line-level linting can't see — near-duplicate hex values, off-scale margins, inline styles where the project uses Tailwind, mechanism mixing within a single component. The insight lives in the distribution. Spec 10 builds a style index parallel to the function index, extracts normalized declarations from five style sources, derives findings statistically from value histograms, and extends the invariant engine so style policy is enforceable in the agent loop.

#### R1: CSS/SCSS Language Support

- **New adapter `TreeSitterCssAdapter`**: Implements the `LanguageAdapter` interface for `.css` and `.scss` files via tree-sitter-css and tree-sitter-scss grammars. Methods returning AST concepts not present in CSS (functions, classes, imports, exports) return empty/null.
- **Grammar loading**: `tree-sitter-css.wasm` and `tree-sitter-scss.wasm` added to `GRAMMAR_FILES` and `LANGUAGE_GRAMMAR_MAP` in parser.ts. Both shipped in `dist/grammars/`.

#### R2: Style Extraction — Everything Normalizes to Declarations

The unit is the **normalized declaration**: `(property, rawValue, normalizedValue, mechanism, file, line, context, variantContext, tokenRef)`.

- **New module `src/styles/styleExtractor.ts`**: Extracts declarations from five mechanisms: CSS/SCSS files (tree-sitter rule-set walking), Tailwind utility classes (class name → declaration expansion), inline styles (`style={{...}}` object expression resolution), CSS-in-JS (styled-components/emotion tagged templates), and design tokens (CSS custom properties, Tailwind theme).
- **New module `src/styles/tailwindExpander.ts`**: Maps Tailwind utility classes to normalized declarations. Supports arbitrary values (`mt-[17px]` → `margin-top: 17px`), variant prefixes (`hover:`, `md:` → `variantContext`), and three-tier config resolution (v3 JS config, v4 CSS `@theme` blocks, bundled defaults).
- **New module `src/styles/tailwindConfigLoader.ts`**: Dynamically loads project's Tailwind config with graceful fallback. Resolves `theme.extend` merged with defaults for v3, parses `@theme` blocks for v4.
- **New module `src/styles/normalizer.ts`**: Color normalization (lowercase, shorthand hex expansion, canonical functional notation), length parsing to `{number, unit}`, short→longhand expansion (`margin: 4px 8px` → four directional declarations sharing source location). Delta-E color distance for value-drift clustering.

#### R3: Style Index — SQLite Storage and Search

- **`style_declarations` table**: Columns for property, raw_value, normalized_value, mechanism, file_path, line, context (selector), variant_context (at-rule prefix), token_ref, content_hash.
- **`style_tokens` table**: Design token registry with name, value, mechanism (`css-custom-property` or `tailwind-theme`).
- **`style_class_usage` table**: Per-file class name usage tracking with mechanism and `unresolvable` flag for dynamically-computed class names.
- **FTS5 virtual table** (`style_declarations_fts`): Full-text search over property and normalized values.
- **Schema migration 2→3**: Creates all three style tables with appropriate indexes.
- **New module `src/styles/styleIndexer.ts`**: Content-hash-based change detection — re-extracts only changed files. Called from `auditRunner.ts` before the analyzer run.
- **New search operators**: `css:<property>`, `value:<normalized-value>`, `mechanism:<css|tailwind|inline|css-in-js|scss>`, `token:<design-token-name>`. When used, `compileToSQL()` JOINs the `style_declarations` table.
- **Code map `styles` section**: Mechanism summary (declaration counts per mechanism), property→value histogram with shares and token coverage, token table.

#### R4: Styles Analyzer — 7 Detectors, 10 Rule IDs

**New analyzer `UniversalStylesAnalyzer`**: DB-based — reads from the full style index rather than per-file AST parsing. Every detector has configurable thresholds and fires only when per-property corpus ≥ `minCorpus`.

| Detector | Rule ID(s) | What it finds | Severity |
|----------|-----------|---------------|----------|
| **Value drift** (color) | `styles/value-drift` | Color near-duplicates (delta-E < 2.0) where one value dominates and a straggler is barely used | warning |
| **Value drift** (exact) | `styles/value-drift` | Exact-value histogram outliers (share < 5% when mode ≥ 10 uses) | warning |
| **Off-scale** | `styles/off-scale` | Scale-family values (margin, padding, gap, font-size) not on the inferred project scale | warning |
| **Undefined class** | `styles/undefined-class` | `className` values with no matching selector in any CSS/SCSS file and not a known Tailwind utility | warning |
| **Token bypass** | `styles/token-bypass` | Normalized value matches a known design token but `tokenRef` is absent | warning |
| **Mechanism fragmentation** | `styles/mechanism-fragmentation` | Same `(property, value)` pair delivered via ≥ 3 different mechanisms | warning |
| **Mechanism mixing** | `styles/mechanism-mixing` | Single component mixing ≥ 3 style mechanisms | suggestion |
| **Declaration-set similarity** | `styles/declaration-set-similarity` | Two CSS rule blocks with Jaccard similarity ≥ 0.9 and ≥ 5 declarations each | suggestion |
| **Z-index sprawl** | `styles/z-index-sprawl` | More than 6 distinct z-index values across the project | warning |
| **Z-index singleton** | `styles/z-index-singleton` | z-index values used exactly once with no other close values | suggestion |

All detectors read corpus statistics from the full SQLite index, so **scoped runs** (changed files only) still compare against the complete project baseline. A fresh drift value in a scoped run is always caught against the full corpus.

#### R5: React Analyzer — Raw-Element Detection

- **`checkRawElements()`**: Auto-detects wrapper components (exported component whose rendered root is a single intrinsic element from the watch list AND which forwards props/children). Flags raw usages of that intrinsic element anywhere outside the wrapper when call sites ≥ `wrapperMinUsages` (default 5).
- **Config**: `rawElementWatchList` (default `['button', 'input', 'select', 'textarea', 'table']`), `wrapperMinUsages`, `componentMap`. `componentMap` overrides auto-detection: `{"button": "Button"}` → any raw `<button>` is a warning (not suggestion).
- Finding message names the wrapper: "raw `<button>` — this project uses `Button` (src/components/Button.tsx)".

#### R6: Style Invariant Rule Kinds

Two new rule kinds added to the invariant engine:

| Rule kind | Purpose | Key config |
|-----------|---------|------------|
| `style-mechanism` | Require allowed style mechanisms per file/glob (e.g., "only Tailwind in `src/components/`") | `allow: ["tailwind"]`, `path` |
| `no-raw-values` | Ban hardcoded values for specific CSS properties (e.g., "no raw colors in `src/pages/`") | `properties: ["color", "background-color"]`, `allowValues`, `path` |

Both query the `style_declarations` table via `CodeIndexDB` for evidence. JSON Schema validation covers the new kinds. `code-audit config rules-create` auto-discovers them alongside the existing five kinds.

### Changed Files

| File | Change |
|------|--------|
| `src/languages/tree-sitter/TreeSitterCssAdapter.ts` | **New** — LanguageAdapter for CSS/SCSS |
| `src/languages/tree-sitter/parser.ts` | Add CSS/SCSS to GRAMMAR_FILES + LANGUAGE_GRAMMAR_MAP |
| `src/languages/index.ts` | Register TreeSitterCssAdapter |
| `src/styles/styleExtractor.ts` | **New** — extraction from all 5 style sources |
| `src/styles/normalizer.ts` | **New** — color/length/shorthand normalization |
| `src/styles/tailwindExpander.ts` | **New** — Tailwind utility → declaration expansion |
| `src/styles/tailwindConfigLoader.ts` | **New** — load project's Tailwind config (v3/v4) |
| `src/styles/styleIndexer.ts` | **New** — sync style declarations to SQLite |
| `src/styles/types.ts` | **New** — style-specific TypeScript interfaces |
| `src/analyzers/universal/UniversalStylesAnalyzer.ts` | **New** — DB-based analyzer with 7 detectors |
| `src/types.ts` | New types: NormalizedDeclaration, StyleToken, StylesAnalyzerConfig; extend ReactAnalyzerConfig |
| `src/codeIndexDB.ts` | SCHEMA_VERSION → 3; new tables (style_declarations, style_tokens, style_class_usage, style_declarations_fts); migration 2→3 |
| `src/search/QueryParser.ts` | 4 new operators: `css:`, `value:`, `mechanism:`, `token:` |
| `src/services/CodeMapGenerator.ts` | New `styles` section with mechanism summary and property histogram |
| `src/analyzers/reactAnalyzer.ts` | `checkRawElements()`; new config fields (rawElementWatchList, wrapperMinUsages, componentMap) |
| `src/auditRunner.ts` | Register styles analyzer; call styleIndexer.syncStyleIndex(); thread React raw-element config |
| `src/config/defaults.ts` | `DEFAULT_ANALYZER_CONFIGS.styles`; `includePaths` extended with `**/*.css`, `**/*.scss`; `enabledAnalyzers` extended |
| `src/invariants/types.ts` | New RuleKind values: `style-mechanism`, `no-raw-values` |
| `src/invariants/ruleEngine.ts` | `checkStyleMechanism()`, `checkNoRawValues()` checkers |
| `src/invariants/invariant-rules.schema.json` | Schemas for two new rule kinds |
| `src/invariants/ruleValidator.ts` | Validation for new rule kinds |
| `src/cli.ts` | RULE_KINDS array extended with two new kinds |
| `bench/corpus/styles/` | **New** — bench fixture project + expected.json |
| `bench/baselines/baseline.json` | Add styles analyzer baseline (9 rule IDs) |
| `src/scripts/runBench.ts` | Styles runner with in-memory seed data |
| `src/__tests__/bench.test.ts` | Updated to 9 analyzers |
| `package.json` | Add tree-sitter-css, tree-sitter-scss devDeps |

## [3.4.0] — 2026-07-23

### Spec-12: Convention Mining — Codebase Convention Discovery and Enforcement

Code Auditor now learns your codebase's unwritten conventions from the function index and flags deviations at suggestion severity. An LLM coding agent unfamiliar with the codebase breaks these conventions silently because no linter enforces them — Spec 12 detects the conventions from the existing SQLite index, flags violations, and can propose ready-to-paste `.codeauditor.json` rules.

#### R1: Convention Mining — Five Domains

Five convention domains are mined from the `functions` and `function_calls` tables at sync time. Every convention stores its `support` (cases that follow) and `total_cases` for confidence (`support / total_cases`). Only conventions meeting the `minCorpus` (default 20) and `modeShare` (default 0.8) thresholds are established.

- **Usage Pairs** (`usage-pair`): Function calls that always co-occur. If 95% of `handleError` callers also call `logError`, a function calling only `handleError` is flagged.
- **Import Form** (`import-form`): Per module specifier + directory, the dominant import style (`default`, `named`, `namespace`, `side-effect`, `require`). Minority import styles in directories where a clear dominant form exists are flagged.
- **Error Handling** (`error-handling`): Per directory, the dominant error-handling pattern (`try/catch`, `.catch()`, `if (err)`, Go-style). Functions in that directory that *have* error handling but use a different shape are flagged. Functions with no error handling are never flagged.
- **Export Shape** (`export-shape`): Per directory, dominant export style (`default` vs `named`). Minority exports are flagged only when a clear dominant shape exists.
- **Naming** (`naming`): Per directory, dominant casing convention (`PascalCase`, `camelCase`, `UPPER_SNAKE`, `snake_case`, `kebab-case`). Non-Latin identifiers are skipped (Spec 21 R5.4).

**New module `src/conventions/conventionMiner.ts`**: Mines all five domains from the SQLite index. Content-hash-based skip prevents redundant mining when the underlying data hasn't changed. Configuration thresholds: `minCorpus` (20), `pairConfidence` (0.9), `modeShare` (0.8), `maxConventionsPerDomain` (200).

**Schema migration 3→4**: New `conventions` table with indexes on domain, rule_id, directory, and hash.

#### R2: Conventions Analyzer

**New analyzer `UniversalConventionsAnalyzer`**: DB-based — reads from the conventions table rather than per-file AST parsing. All findings ship at `suggestion` severity by default (promotable via `severityOverrides`).

| Rule ID | Domain | What it finds |
|---------|--------|---------------|
| `conventions/usage-pair` | usage-pair | Function calls antecedent without its required consequent |
| `conventions/import-form` | import-form | Minority import style where a dominant form is established |
| `conventions/error-handling` | error-handling | Different error-handling shape from the directory convention |
| `conventions/export-shape` | export-shape | Minority export style where a dominant shape is established |
| `conventions/naming` | naming | Minority casing convention where a dominant casing is established |

#### R3: CLI Commands

**New command group `code-audit conventions`**:
- `code-audit conventions list [--domain <domain>] [--json]` — list all mined conventions with support/confidence
- `code-audit conventions propose [--domain <domain>] [--json]` — emit ready-to-paste `.codeauditor.json` rules. Only `naming` → `naming` rule kind and `import-form` → `import-ban` rule kind produce proposals. Other domains are detector-only.

#### R4: Bench Fixture

- **`bench/corpus/conventions/`** — fixture project with:
  - `src/fixture.ts` — one violation per domain (usage-pair, import-form, error-handling, export-shape, naming)
  - `src/approved.ts` — near-miss file following all conventions (zero violations expected)
  - `src/no-mode/` — mixed-shape directory below `modeShare` threshold where zero findings are expected
  - `expected.json` — ground truth manifest with 5 expected violations at suggestion severity

### Changed Files

| File | Change |
|------|--------|
| `src/types.ts` | Add `Convention`, `ConventionMiningConfig`, `ConventionsAnalyzerConfig` types |
| `src/codeIndexDB.ts` | SCHEMA_VERSION → 4, `conventions` table, migration 3→4, `mineConventions()` in `deepSync()` |
| `src/conventions/conventionMiner.ts` | **New** — five-domain mining from functions/calls tables |
| `src/analyzers/universal/UniversalConventionsAnalyzer.ts` | **New** — DB-based analyzer, suggestion-only findings |
| `src/auditRunner.ts` | `conventions` entry in `DEFAULT_ANALYZERS` |
| `src/config/defaults.ts` | `DEFAULT_ANALYZER_CONFIGS.conventions`, enabled analyzers |
| `src/cli.ts` | `conventions list` and `conventions propose` subcommands |
| `SKILL.md` | "mine and propose rules" workflow |
| `bench/corpus/conventions/` | **New** — bench fixture project + expected.json |
| `bench/baselines/baseline.json` | Add conventions analyzer baseline (5 rule IDs) |
| `src/scripts/runBench.ts` | Conventions runner with in-memory seed data |
| `src/__tests__/bench.test.ts` | Updated to 10 analyzers |

### Spec-13: Hotspots & Temporal Analysis — Churn, Trends, and Diverging Clones

Spec 13 adds five temporal-analysis capabilities: git-powered churn tracking, hotspot scoring (churn × complexity), ownership/bus-factor detection, audit trend analysis, and diverging-clone detection. All git access is read-only and degrades gracefully when no repo exists.

#### R1: Churn Extraction

- **New module `src/churn/churnExtractor.ts`**: Shells out to `git log --numstat` and `git log -p` for per-file and per-function churn. Gracefully handles missing git repos (logs warning, returns empty). Returns cost measurements (`{ fileCount, functionCount, durationMs }`).
- **`file_churn` table** (schema v5): `file_path`, `commit_count`, `lines_added`, `lines_deleted`, `distinct_authors`, `dominant_author`, `dominant_author_share`, `last_touched`.
- **`function_churn` table** (schema v5): `function_id` FK to `functions`, `function_name`, `file_path`, `commit_count`, `distinct_authors`, `dominant_author`, `dominant_author_share`, `renamed` flag, `confidence`.
- **Schema migration** (4→5): Creates both churn tables + `dry_pair_history` table + indexes.
- **Sync integration**: `extractChurn()` called from `deepSync()` after indexing, gated by git HEAD + window meta hash cache invalidation.

#### R2: Hotspot Scoring

- **New module `src/hotspots/hotspotScorer.ts`**: Percentile-based scoring combining churn and complexity. Function hotspot = `churnPercentile × complexityPercentile`, scaled to [0, 1]. File hotspot = `fileChurnPercentile × maxFunctionComplexityPercentileInFile`. Zero-churn files score 0 (never penalized for complexity alone).
- **`hotspot_scores` table**: Cached scores recomputed on sync (like conventions).
- **Finding reordering** (`auditRunner.ts`): Within each severity tier, findings sort by containing function's hotspot score descending (falling back to file hotspot, then original order).
- **`hotspot` field on every Violation**: Optional `hotspot?: number` field on `Violation` type, populated from containing function's or file's hotspot score. Included on all output surfaces (JSON, HTML, CSV, SARIF).

#### R3: Ownership / Bus-Factor Detection

- **Bus-factor analysis**: For files and functions in the top quartile of hotspot scores, checks if `dominant_author_share ≥ 0.9` (single author owns ≥90% of commits). Flags emitted as report-level `busFactorRisks` array.
- **CLI visibility**: `code-audit hotspots` command shows ⚠ icon next to bus-factor risks.

#### R4: Ledger Trends

- **New CLI subcommand** `code-audit ledger trends [--since <runId>] [--json]`: Compares fingerprint sets across consecutive same-target full-audit runs. Tracks `newCount`, `fixedCount`, and `net` per rule. Output includes comparison basis (target, run pairs, time range).
- **Filtering**: Excludes non-full-audit runs and runs of different targets. Requires ≥2 full-audit runs of the same target.

#### R5: Diverging Clones

- **New rule** `dry/diverging-clone` at **suggestion** severity: Detects clone pairs whose similarity has declined across consecutive audit runs. Pair identity is fingerprint-based (`file + enclosingSymbol`), not content-hash-based (stable across line drift).
- **Two-phase mechanism**:
  1. **Seed phase**: During DRY analysis, pairs with similarity ≥ `minPairSimilarity` (0.5) are persisted into `dry_pair_history`.
  2. **Tracking phase**: On every full audit, all historically-tracked pairs are re-measured. If similarity drops by ≥ `divergenceThreshold` (0.05) for `divergenceRuns` (2) consecutive runs → emit violation.
- **`dry_pair_history` table**: `pair_fingerprint` (stable identity key), file/symbol/line/content-hash per block, `similarity`, `timestamp`, `run_id`. Content hashes are data (not keys).
- **Config**: `DivergenceConfig` with `divergenceThreshold` (0.05), `divergenceRuns` (2), `minPairSimilarity` (0.5) in `DEFAULT_ANALYZER_CONFIGS.dry.divergence`.
- **Re-evaluation condition**: The rule enters at `suggestion` severity and cannot be promoted to `warning` until ≥10 divergence findings exist across organic full runs. Divergence detection requires ≥2 consecutive full-run similarity snapshots — structurally unavailable from a static bench corpus. The bench fixture validates detector logic correctness; real-world efficacy is deferred. When the condition is met, re-run triage through the Spec 11 R5 recalibration pipeline.

#### R6: Bench Fixtures & Baseline

- **New corpus** `bench/corpus/diverging-clones/`: Fixture files (`clone_a.ts`, `clone_b.ts`) with seeded `dry_pair_history` rows simulating a tracked pair with declining similarity (0.85 → 0.78 → 0.68) across three runs.
- **Bench runner** (`runBench.ts`): `diverging-clones` entry with in-memory `dry_pair_history` seeding → violation detection → F1/recall/precision computation.
- **Baseline** (`baseline.json`): `diverging-clones` entry with `dry/diverging-clone` rule at F1=1.0.
- **Bench test** (`bench.test.ts`): Updated to 11 analyzers.

### Changed Files

| File | Change |
|------|--------|
| `src/types.ts` | `ChurnConfig`, `HotspotEntry`, `TrendSummary`, `DivergenceConfig` types; `hotspot` field on `Violation` |
| `src/codeIndexDB.ts` | SCHEMA_VERSION → 5, `file_churn`, `function_churn`, `dry_pair_history` tables, migration 4→5 |
| `src/churn/churnExtractor.ts` | **New** — git shell-out for per-file and per-function churn |
| `src/hotspots/hotspotScorer.ts` | **New** — percentile math, hotspot scoring, bus-factor detection |
| `src/auditRunner.ts` | Hotspot-based finding reordering, hotspot field attachment, two-phase diverging-clone tracking (seed + re-measure) |
| `src/ledger.ts` | `getTrends()` — same-target full-run fingerprint trend comparison |
| `src/cli.ts` | `hotspots` command, `ledger trends` subcommand |
| `src/config/defaults.ts` | Churn and divergence configs |
| `src/reporting/jsonReportGenerator.ts` | `hotspot` field in output |
| `src/reporting/htmlReportGenerator.ts` | `hotspot` field in output |
| `src/reporting/csvReportGenerator.ts` | `hotspot` field in output |
| `src/reporting/sarifReportGenerator.ts` | `hotspot` field in `properties` |
| `bench/corpus/diverging-clones/` | **New** — bench fixture project + expected.json |
| `bench/baselines/baseline.json` | Add diverging-clones analyzer baseline |
| `src/scripts/runBench.ts` | Diverging-clones runner with in-memory seed data |
| `src/__tests__/bench.test.ts` | Updated to 11 analyzers |
| `SKILL.md` | Hotspot + trends workflows |


### Spec-14: Graph & Architecture Metrics — Call Graphs, Centrality, Community Detection, and Martin Instability

Spec 14 adds network analysis to the code auditor: call-graph construction, centrality ranking (PageRank + betweenness), community detection vs directory structure, Martin instability metrics, DOT/Mermaid output, and blast-radius estimates in the hook path. All output is advisory — reports and annotations only, zero violations.

#### R1: Graph Construction and Caching

- **`src/graph/callGraph.ts`** — `buildCallGraph(db)`: Constructs the function call graph from `function_calls` joined with `functions`. Resolves `callee_name` TEXT → `functions.id` via name join. Edge weight = call-site count (duplicate `(caller_id, callee_name)` rows aggregate). Reports `unresolvedShare` for calls to symbols not in the index.
- **`src/graph/importGraph.ts`** — `buildImportGraph(db)`: Derives file-level imports by aggregating `function_dependencies` joined with `functions.file_path`. Resolves dependencies using 4 strategies: exact match, relative path resolution, module name matching (packages), and fuzzy path matching.
- **`graph_cache` table** (schema v6): Persistent SQLite cache for adjacency, populated after each full sync and rebuilt entirely on each scoped sync. Columns: `graph_type` ('call' or 'import'), `node_key`, `neighbor_key`, `weight`. Stale edges cleared on rebuild — no accumulation.
- **Schema migration 5→6**: Creates `graph_cache` table with primary key on `(graph_type, node_key, neighbor_key)`.
- **Incremental scoped-sync**: Cache rebuilt from scratch on each sync via `populateCallGraphCache(db)` and `populateImportGraphCache(db)` called from `deepSync()`.

#### R2: Centrality and Risk Ranking

- **`computePageRank(adjacency, damping=0.85, convergence=1e-6)`**: Standard iterative PageRank on weighted directed graph. Initializes all nodes to 1/N, iterates until max change < convergence (capped at 100). Handles dangling nodes with uniform teleportation distribution.
- **`computeBetweenness(adjacency, nodeIds)`**: Brandes exact algorithm for N ≤ 2000 nodes. Brandes-Pich pivot sampling above cap. Uses directed edge traversal (BFS on outgoing edges only). Pivot count reported in output.
- **`computeRisk(db, adjacency, nodeIds, nodeNames, nodePaths)`**:
  - Percentile math: `(rank - 1) / (total - 1)` for PageRank, betweenness, and complexity
  - Untested detection: 2-hop transitive caller search via graph cache; if no caller file matches test globs (`**/*.{test,spec}.*`, `**/__tests__/**`) → untested
  - Formula: `risk = max(pagerank%, betweenness%) × complexity% × (1 + untested)` where untested = 1 if true, 0 otherwise
  - Returns `RiskEntry[]` sorted by risk descending
- **`code-audit risk` CLI**: `risk [--limit <n>] [--json] [--path <dir>] [--format dot]` — ranked table with PageRank%, Betweenness%, Complexity%, Untested, Risk Score. `--format dot` emits call-graph neighborhood (depth 2) of top-N risk functions.

#### R3: Community Detection vs Directory Structure

- **`detectCommunities(adjacency, filePaths)`**: Louvain two-phase greedy modularity optimization. Converts directed graph to undirected (summing weights). Phase 1: greedy node movement with strict `gain > 0`. Phase 2: community aggregation. Iterates until modularity gain < 1e-5. Returns `CommunityResult` with `communities` map, `communityCount`, and `modularity`.
- **`computeDirectoryPurity(communities, filePaths)`**: Per-directory purity (share of files in plurality community), weighted agreement score, split candidates (directories spanning ≥2 communities with ≥5 files each), merge candidates (one community dominating ≥2 directories).
- **`code-audit architecture` CLI**: `architecture [--json] [--path <dir>] [--format dot|mermaid]` — directory purity table, main-sequence distance table, split/merge candidates. `--format` emits import graph colored by community.

#### R4: Instability and Abstractness (Martin Metrics)

- **`computeMartinMetrics(db, importGraph)`**: Per-directory Ce (efferent couplings), Ca (afferent couplings), I = Ce/(Ca+Ce), A from per-file AST scan of export type/interface declarations, D = |A+I-1|. Returns `MartinEntry[]` sorted by D descending.
- **Abstractness verification**: Per-file AST scan counts `export type` and `export interface` declarations. Dead-path guard: bench fixture includes `src/interfaces/payments.ts` with `export interface IPaymentProcessor` — test asserts `abstractness > 0`.
- Included in `code-audit architecture` output and `code_map` `architecture` section.

#### R5: Graph Output Formats

- **`src/graph/outputFormatter.ts`** — `toDot(graph, options?)`: Standard DOT format with community-based node coloring, legend, edge labels with weight. `toMermaid(graph, options?)`: Mermaid `graph TD` with `classDef`/`class` for community styling. Zero rendering dependencies — pure string emission.

#### R6: Blast Radius in Hook Path

- **`src/graph/blastRadius.ts`** — `computeImpact(db, functionIds)`: Recursive CTE against `graph_cache` to walk the caller graph outward (depth-capped at 10). Counts `is_exported=1` rows among reachable callers. Cost scales with BFS neighborhood size, not codebase size.
- **Hook path integration** (`auditRunner.ts`): After `detectChangedFunctions()` in diff-scoped audit, calls `computeImpact()`. Measured with `performance.now()` — if >100ms, emits warning and skips annotation (disabled-by-default when over budget). Human output: "reaches N callers, M exports" per changed function.

#### Bench Fixture

- **`bench/corpus/graph/`**: Synthetic source files producing known call graph and import graph structures:
  - `src/core.ts`: High-PageRank hub function
  - `src/bridge.ts`: High-betweenness bridge function
  - `src/untested.ts`: Central function with no test coverage
  - `src/module_a/a1.ts`, `src/module_a/a2.ts`: Community A
  - `src/module_b/b1.ts`, `src/module_b/b2.ts`: Community B
  - `src/module_c/c_a.ts`, `src/module_c/c_b.ts`: Community C split across directory boundary
  - `src/interfaces/payments.ts`: Exported interfaces for A > 0 assertion
  - `expected.json`: `kind: "metrics"` with `expectedMetrics` range assertions (communityCount, abstractness > 0, etc.)
- **Bench runner**: `graph` entry in `buildAnalyzers()` with expectedMetrics range checks
- **Baseline**: `graph` entry in `baseline.json` (empty rules, metrics-only)

#### Unit Tests (51 tests across 3 files)

- **`src/graph/__tests__/callGraph.test.ts`** (23 tests): PageRank on 3-node chain, 4-node converging graph, convergence within few iterations; Brandes exact betweenness on 5-node path, star graph with bidirectional edges, disconnected graph; risk formula — percentile math, untested penalty, field validation; buildCallGraph — node IDs, names, paths, adjacency, duplicate call site weight; buildCallGraphFromCache.
- **`src/graph/__tests__/importGraph.test.ts`** (17 tests): buildImportGraph — file nodes, intra-module imports, empty DB; detectCommunities — two-cluster graph, positive gain merging, empty/single-node graphs; computeDirectoryPurity — aligned communities, split detection, weighted agreement; computeMartinMetrics — Ce/Ca/I/D, abstractness > 0 guard, concrete-only A=0, distanceFromMain sorting.
- **`src/graph/__tests__/graphCache.test.ts`** (11 tests): populateCallGraphCache — edge correctness, weight=1, duplicate aggregation, stale edge clearance; populateImportGraphCache — edge correctness, stale clearance; incremental update simulation — new functions/calls, removed calls, new dependencies, empty rebuild, cache matches direct build.

### Changed Files

| File | Change |
|------|--------|
| `src/types.ts` | Add `RiskEntry`, `DirectoryPurity`, `MartinEntry`, `BlastRadiusImpact`, `GraphStats`, `CallGraph`, `ImportGraph`, `CommunityResult`, `PurityResult` |
| `src/codeIndexDB.ts` | SCHEMA_VERSION → 6, `graph_cache` table, migration 5→6, `getGraphStats()` |
| `src/graph/callGraph.ts` | **New** — buildCallGraph, computePageRank, computeBetweenness, computeRisk, populateCallGraphCache, buildCallGraphFromCache |
| `src/graph/importGraph.ts` | **New** — buildImportGraph, detectCommunities, computeDirectoryPurity, computeMartinMetrics, populateImportGraphCache, buildImportGraphFromCache |
| `src/graph/outputFormatter.ts` | **New** — toDot, toMermaid (string emission) |
| `src/graph/blastRadius.ts` | **New** — computeImpact (recursive CTE, not full adjacency load) |
| `src/graph/__tests__/callGraph.test.ts` | **New** — 23 tests: PageRank, Brandes, risk, buildCallGraph, cache |
| `src/graph/__tests__/importGraph.test.ts` | **New** — 17 tests: Louvain, Martin metrics, A > 0, import graph |
| `src/graph/__tests__/graphCache.test.ts` | **New** — 11 tests: cache population, incremental update simulation |
| `src/auditRunner.ts` | Blast radius integration in scoped audit path |
| `src/cli.ts` | `index status` subcommand, `risk` command, `architecture` command |
| `src/config/defaults.ts` | Graph config (betweennessExactNodeCap, blastRadiusEnabled, etc.) |
| `src/services/CodeMapGenerator.ts` | `risk` and `architecture` sections (conditional, try/catch) |
| `bench/corpus/graph/` | **New** — bench fixture with synthetic graph + expectedMetrics |
| `bench/baselines/baseline.json` | Add `graph` entry (empty rules, metrics-only) |
| `src/scripts/runBench.ts` | Graph runner with expectedMetrics range assertions |
| `src/__tests__/bench.test.ts` | Updated to 12 analyzers |
| `SKILL.md` | `risk` and `architecture` command docs |

### Spec-11 R5 Recalibration Audit (2026-07-20)

Spec 11 R5's mechanical recalibration was applied to `defaults.ts` as part of Spec-11 closure. A subsequent audit of the recalibration table against external corpus evidence identified a pipeline defect — **"TBU Cliff + Single-Corpus Overfit"** — described in `bench/results/spec-11-recalibration-audit.md`. The recalibration has been corrected:

**Pipeline defect**: The judged-true formula `true / (true + false)` excludes TBU findings from both numerator and denominator. Real findings classified as TBU (because they're "not worth fixing on THIS corpus") contribute nothing to keeping a rule alive. The self-audit corpus is adversarial for data-access rules — the tool's own source contains SQL pattern-matching logic that the detector misreads as database calls. On an external corpus (27-sample Gin-like triage), `loop-query` scored 50% judged-true vs 0% on self-audit.

**Severity corrections in `defaults.ts`**:

| Rule | Pre-audit | Post-audit | Δ | Rationale |
|------|----------|------------|---|-----------|
| `missing-org-filter` | off | **suggestion** | ↑ | Domain mismatch confirmed for non-SaaS, but must remain visible for multi-tenant apps |
| `unknown-table` | off | **suggestion** | ↑ | Requires user-provided schema; must remain re-enablable |
| `sql-injection-risk` | off | **suggestion** (restored) | ↑ | 50% judged-true on external corpus; self-audit scores were dogfooding artifacts |
| `loop-query` | off | **warning** (restored) | ↑ | 50% judged-true on external corpus with confirmed production N+1s |
| `unfiltered-query` | off | **suggestion** (restored) | ↑ | Insufficient external evidence to disable; keep at suggestion pending validation |
| `direct-sql` | off | **suggestion** (restored) | ↑ | May have value on external corpora; restore pending evidence |
| `single-responsibility` | **critical** | **warning** (restored) | ↓ | 0.98 judged-true but length heuristics should not block hooks |
| `solid/class-size` | warning | **warning** (promoted) | = | 1.00/1.00 on 27 findings; one-tier promotion correct |
| `dependency-inversion` | warning | **warning** (promoted) | = | 1.00/1.00 on 16 findings; one-tier promotion correct |

Net effect: 6 rules restored from disabled, 1 promotion reversed, 2 promotions retained, 2 rules demoted to suggestion instead of off.

**Process amendments** (recorded in `bench/results/recalibration.md` Limitations):
- Multi-corpus validation required before disabling any rule globally
- Test-fixture findings excluded from judged-true denominator (calibration artifacts, not false positives)
- Heuristic promotion capped at warning tier — length/parameter/count rules should not block hooks
- Re-evaluate when ≥10 external-corpus findings exist for each data-access rule

### Changed Files

| File | Change |
|------|--------|
| `src/config/defaults.ts` | Corrected `severityOverrides` (4 overrides, 5 restores); added audit report reference in comment |
| `bench/results/spec-11-recalibration-audit.md` | **New** — full audit report with per-finding triage data, pipeline defect analysis, external corpus cross-reference |
| `bench/results/recalibration.md` | Updated with corrected recalibration table, audit amendment note, TBU-cliff limitation documentation |

### Spec-15: Cross-Domain Joins — Schema Lifecycle, Validation Bypass, and Coverage by Importance

Spec 15 adds five detectors that no single per-file analyzer can run alone. Each joins the SQLite index tables built by earlier specs — `schema_usage` (Spec 14), `graph_cache` (Spec 14), `hotspot_scores` (Spec 13), `coverage_data` (Spec 15 R4) — to produce findings at the system level. **All detectors enter at `suggestion` severity.**

#### R1: Schema Lifecycle Detection

Three detectors query `schema_usage` joined with `graph_cache` and `functions`:

- **Written-never-read** (`cross-domain/written-never-read`): Tables with INSERT/UPDATE/CREATE usage but zero SELECT. Catches write-only tables that may be abandoned or log sinks no one queries.
- **Read-never-written** (`cross-domain/read-never-written`): Tables with SELECT usage but zero INSERT/UPDATE/CREATE. Catches external-data reads where the codebase never writes — possible data-source documentation gaps.
- **Transaction-boundary risk** (`cross-domain/transaction-boundary-risk`): Functions writing ≥ `txnTableMax` (default 4) distinct tables, including callee tables via depth-1 BFS on `graph_cache`. Flags functions whose transaction scope is too wide (coordinator anti-pattern).

**New analyzer `CrossDomainAnalyzer`**: Extends `UniversalAnalyzer` with a full `analyze()` override — bypasses the per-file AST loop and queries the SQLite DB directly. Population happens in `UniversalSchemaAnalyzer.analyzeAST()`: after `findTableReferences()` extracts table names, each reference is written to `schema_usage` (idempotent per-file).

**Schema migration 6→7**: `schema_usage` table with columns `(table_name, file_path, function_name, usage_type, analyzer)`. Indexed on `(table_name, usage_type)`.

#### R2: ORM-Aware Schema Extraction

- **New module `src/analyzers/orm/`** — adapter registry pattern (same shape as `LanguageAdapter` registry):
  - `OrmAdapter` interface: `extractTableReferences()` and `extractSchemaDefinitions()`
  - **Drizzle adapter**: Detects `pgTable`/`mysqlTable`/`sqliteTable` schema definitions, `.select().from()` query chains
  - **Prisma adapter**: Parses `schema.prisma` model definitions, `prisma.model.operation()` query patterns
- **Integration**: `UniversalSchemaAnalyzer.findTableReferences()` queries the ORM registry before falling back to SQL pattern detection

#### R3: Validation-Bypass Detection

**Detector** (`cross-domain/validation-bypass`): Flags functions that write data without reaching a validator, when their directory peers typically do.

**Primary — provenance-based**: Uses Spec 21's `VALIDATOR_PACKAGES` (zod, joi, ajv, valibot, class-validator, yup, typebox, superstruct, io-ts) to identify validators via import provenance. Per-identifier detection: a function is a validator iff `isValidatorProvenanced()` holds for usage *inside its body* (its own `used_imports` include a validator package), not merely because it cohabits a zod-importing file.

**Conjunctive fallback**: Only when zero provenance-detected validators exist AND no user config is provided → `name GLOB 'validate*' OR name GLOB 'assert*'` heuristics with downgraded confidence.

**Algorithm**: Groups writers (functions with INSERT/UPDATE/CREATE in `schema_usage`) by directory. For each directory with ≥ `minCorpus` (default 20) writers, BFS depth ≤ `depth` (default 3) through `graph_cache` call edges. If ≥ `modeShare` (default 0.8) of writers reach a validator, flags uncovered writers.

**Config** (`validatorBypass` in `CrossDomainConfig`): `modeShare` (0.8), `minCorpus` (20), `depth` (3).

#### R4: Coverage by Importance

- **New module `src/coverage/`** — LCOV (`.info`) and Istanbul (JSON) coverage format parsers with auto-detection
- **`coverage_data` table**: `(file_path, function_name, line_pct, branch_pct, statement_pct, function_pct, uncovered_lines, source_format)` — same schema as `hotspot_scores` with coverage columns
- **`code-audit coverage`** CLI: `coverage --import <path>` (auto-detect format, store in SQLite), `coverage --by-risk [--json]` (show coverage gaps ranked by hotspot score)
- **Detector** (`cross-domain/uncovered-risk`): Exported functions in the top `topRiskDecile` (default 0.1) of hotspot scores with no measured coverage → flag at `suggestion` severity. Coverage findings include `source_format` and `basis` (measured or static-reach) on every output surface. Stale coverage imports (>7 days since last import) produce a warning. **Static-reach fallback**: When no `coverage_data` exists, checks if each high-risk function is reachable from any test file via call-graph BFS.

#### R5: Bench Fixtures

- **New corpus `bench/corpus/cross-domain/`**: 8 fixture source files in directory-structured layout:
  - `src/orders/orders.ts` — 7 writer functions, 4 reach validator → 3 bypass violations
  - `src/validators/validators.ts` — zod-importing validator functions for provenance detection
  - `src/audit/audit.ts` — read-only module (read-never-written)
  - `src/sessions/sessions.ts` — isolated write-only module (written-never-read)
  - `src/users/users.ts` — read+write module (no lifecycle violation)
  - `src/risk/risk.ts` — high-risk functions (uncovered-risk)
  - `src/tests/orders.test.ts` — test file providing call-graph edges
- **`expected.json`**: Metrics-only manifest (`kind: "metrics"`) with min-count ranges per detector. Vacuous precision/recall/F1=1.0000 (metrics-only: no expectedViolations list).
- **Bench runner**: Seeds `schema_usage` (11 entries), `graph_cache` (10 edges), `hotspot_scores` (5 entries), `coverage_data` (1 entry), and `functions` (16 functions) in-memory, then runs `CrossDomainAnalyzer.analyze()`.

### Changed Files

| File | Change |
|------|--------|
| `src/analyzers/crossDomain/CrossDomainAnalyzer.ts` | **New** — post-analysis DB queries for 5 detectors |
| `src/analyzers/crossDomain/__tests__/CrossDomainAnalyzer.test.ts` | **New** — unit tests for R1+R3 detectors |
| `src/analyzers/orm/types.ts` | **New** — `OrmAdapter` interface |
| `src/analyzers/orm/adapterRegistry.ts` | **New** — ORM adapter registry |
| `src/analyzers/orm/drizzleAdapter.ts` | **New** — Drizzle ORM schema/query extraction |
| `src/analyzers/orm/prismaAdapter.ts` | **New** — Prisma ORM schema extraction |
| `src/analyzers/orm/index.ts` | **New** — ORM module barrel export |
| `src/analyzers/orm/__tests__/ormAdapters.test.ts` | **New** — unit tests for Drizzle + Prisma |
| `src/coverage/lcovParser.ts` | **New** — LCOV `.info` parser |
| `src/coverage/istanbulParser.ts` | **New** — Istanbul JSON parser |
| `src/coverage/coverageService.ts` | **New** — coverage storage/query in SQLite |
| `src/coverage/__tests__/parsers.test.ts` | **New** — unit tests for coverage parsers |
| `src/types.ts` | Add `CrossDomainConfig`, `CoverageEntry`, `OrmAdapter`/`OrmTableReference` types |
| `src/codeIndexDB.ts` | SCHEMA_VERSION → 7, `schema_usage` + `coverage_data` tables, migration 6→7 |
| `src/analyzers/universal/UniversalSchemaAnalyzer.ts` | schema_usage recording, `txnTableMax` config field |
| `src/auditRunner.ts` | Cross-domain analyzer entry, config forwarding |
| `src/config/defaults.ts` | Cross-domain + coverage configs |
| `src/cli.ts` | `coverage --import` and `coverage --by-risk` commands |
| `src/services/CodeMapGenerator.ts` | Coverage-by-risk section |
| `src/scripts/runBench.ts` | Cross-domain bench runner with in-memory seed data |
| `bench/corpus/cross-domain/` | **New** — bench corpus + expected.json |
| `bench/baselines/baseline.json` | Add cross-domain analyzer baseline |
| `src/__tests__/bench.test.ts` | Updated to 10 analyzers |

## [3.2.0] — 2026-07-23

### Spec-21: Language-Neutral Detection — Provenance-Based DB Detection

Provenance-based detection replaces English name-list matching (`dbReceiverNames`) as the primary mechanism for identifying database handles. Instead of asking "is this variable named `db`?", the system asks "where did this variable's value come from?" An identifier is DB-provenanced if it came from: a known DB package import (`better-sqlite3`, `drizzle-orm`, `@prisma/client`, `pg`, `mysql2`, etc.), a `.prepare()`/`.exec()` chain on a provenanced receiver, a `D1Database`-annotated type, or an `env.DB` binding. Provenance propagates through assignment, destructuring, and cross-file export/import.

This makes detection work for any language — a Portuguese `banco`, Russian `база`, or German `datenbank` identifier is detected as long as it traces back to a known DB package import. The English name lists remain as fallbacks for codebases whose provenance is invisible (dynamic requires, injected globals).

#### R1: Provenance Resolver

- **New module `src/analyzers/provenance.ts`**: Shared detection utility consumed by both the schema and data-access analyzers.
- **`isDBProvenanced()`**: Given a call-expression AST node, determines if its callee is DB-provenanced via import tracing, binding detection, type annotation, or propagation.
- **`extractDBProvenancedImports()`**: Extracts all DB-provenanced identifiers from a file's imports by matching import specifiers against `DB_PACKAGES`.
- **`propagateProvenance()`**: Propagates provenance through assignment (`const x = drizzle(env.DB)`), destructuring, class field initialization, default parameters, and type annotations.
- **`ProvenanceContext`**: Built once per file, cached for all analyzer calls on that file. Holds the resolved set of DB-provenanced and validator-provenanced identifiers with evidence chains.
- **`ProvenanceEvidence`**: Records the reason (`package`, `binding`, `type`, `propagation`, `fallback`), source (e.g., "named import from drizzle-orm"), and chain of propagation for each provenanced identifier.

#### R2: Conjunctive Inference

- **Conjunctive guard**: A variable is DB-provenanced ONLY through provenance-linked evidence. Rules that do NOT qualify: name alone (a variable named `database` without provenance → NO), method alone (`.first()` without DB-provenanced receiver → NO), Map named `database` with `.first()` calls → zero violations.
- **`inferReceivers()`**: During full sync, finds call expressions where the method name matches `DB_CALL_METHODS` AND the receiver traces to a provenanced source through assignment chains. Adds intermediate identifiers to the inferred set.
- **`config detection`**: New CLI command showing the resolved provenance set with per-entry evidence, including `reason` and `chain` fields. Visible fallback entries (`reason: 'fallback'`) signal "caught by name, not provenance."
- **Cross-file provenance**: Stored in `metadata_json` column of the `functions` table during sync. Scoped runs (hook path) consume stored provenance; full-sync runs may use on-demand reads. Hook-latency measurement (`provenanceResolutionMs`) tracked on every scoped run per Spec 14 R6.2 precedent.

#### R3: Detection Modes

A single shared `detection.mode` config key replaces the planned per-analyzer mode configs:

| Mode | Behavior |
|------|----------|
| `hybrid` (default) | Provenance-primary + conjunctive name-fallback. Provenance resolves first; unresolved identifiers matching `dbReceiverNames` or `dbBindingNames` get `reason: 'fallback'`. |
| `provenance` | Strict provenance only. Never consults name lists. For codebases with fully visible provenance chains. |
| `names` | Legacy English-only name matching. Opt-in escape hatch for users who need the old behavior unchanged. |

#### R4: Validator Provenance

- **`VALIDATOR_PACKAGES`**: `zod`, `joi`, `ajv`, `valibot`, `yup`, `superstruct`, `arktype`, `@sinclair/typebox`, `class-validator`.
- **`extractValidatorProvenancedImports()`**: Same pattern as DB provenance extraction but for validator packages.
- **Infrastructure ready for Spec 15**: Validator provenance is computed and stored; the `validate*`/`assert*` name heuristic is defined for the validator-bypass detector in Spec 15.
- **Config**: `validatorPackageList` in `defaults.ts` (shipped list, user-extensible). Detection mode is the shared `detection.mode` key.

#### R5: Unicode Identifier Correctness

- **QueryParser camelCase splitting** (line 554): `/(?=[A-Z])/` → `/(?=\p{Lu})/u` — handles all Unicode uppercase.
- **QueryParser token matching** (line 286): `\w+` → `[\p{L}\p{N}_]+` — matches non-Latin characters.
- **codeIndexDB-enhanced camelCase breakdown** (line 583): `/([A-Z])/g` → `/(\p{Lu})/gu`.
- **ruleEngine exported symbol extraction** (lines 489-514): `\w` → `[\p{L}\p{N}_]` with `u` flag in all three regex patterns.
- **Non-Latin unclassifiable guard**: The naming analyzer treats identifiers containing characters outside `[\p{Script=Latin}\p{N}_$]` as unclassifiable — returns zero violations instead of flagging what it cannot parse.

#### R6: Fixtures and Spec 11 Amendment

- **7 new fixtures** in `src/__tests__/fixtures/spec-21/`:
  - `banco-provenance.ts` — Portuguese identifier, provenance-only detection
  - `cyrillic-ids.ts` — Cyrillic identifier "база", Unicode correctness end-to-end
  - `map-named-database.ts` — conjunctive guard (Map named `database` → zero violations)
  - `fallback-global.ts` — injected global caught under hybrid mode via name fallback
  - `validator-zod-portuguese.ts` — validator recognized via provenance
  - `cyrillic-naming.ts` — Cyrillic exports → unclassifiable → zero naming violations
  - `cross-file-provenance/provider.ts` + `consumer.ts` — export/import provenance chain
- **Spec 11 amendment**: Bench corpus gains a non-English-identifier fixture project (mixed Portuguese/German/Japanese identifiers, DB access via provenance only). Per-rule precision/recall is reported on it alongside the English corpora. Detection gap between the two is a release-blocking finding.

### Changed Files

| File | Change |
|------|--------|
| `src/analyzers/provenance.ts` | **New** — core provenance module (package lists, extraction, propagation, inference) |
| `src/analyzers/universal/UniversalDataAccessAnalyzer.ts` | Replace `isDBCallee()`, `isDbCallNode()`, `isOrmPattern()` with provenance-based detection |
| `src/analyzers/universal/UniversalSchemaAnalyzer.ts` | Replace `passesFileGate()`, `isDbMemberCall()` with provenance calls |
| `src/config/defaults.ts` | Add `detection: { mode: 'hybrid' }` default; add `validatorPackageList` default |
| `src/auditRunner.ts` | Wire provenance context and detection config into analyzer config |
| `src/types.ts` | `ProvenanceEvidence`, `DetectionConfig` interfaces |
| `src/cli.ts` | `config detection` command |
| `src/codeIndexDB.ts` | Add `provenance` field to metadata_json |
| `src/search/QueryParser.ts` | Unicode-aware regexes (R5) |
| `src/codeIndexDB-enhanced.ts` | Unicode-aware camelCase breakdown (R5) |
| `src/invariants/ruleEngine.ts` | Unicode-aware regex + non-Latin unclassifiable guard (R5) |
| `src/__tests__/fixtures/spec-21/` | **New** — 7 fixture files |
| `src/__tests__/provenance.test.ts` | **New** — unit + integration tests |

## [3.1.0] — 2026-07-20

### Spec-17: Signal Hotfix — Noise Reduction Across All Analyzers

Large-scale noise reduction targeting all 6 analyzers based on a real-corpus diagnostic report (3,871 files, 6,159 functions, 26,119 findings — ~96% noise). Every noise class in the diagnostic is addressed at the defect level. **R1 diagnosis**: The `sql-injection` rule in the schema analyzer used regex-based string-pattern matching across all source files, producing ~15,000 findings in the self-audit. Only a handful of those involved actual SQL-context string concatenation; the vast majority flagged template-literal interpolations inside non-SQL string expressions (logging, URLs, error messages). This was the single largest noise source in the corpus.

#### R1: Documentation Analyzer

- **R1.1 — Anonymous callbacks skipped**: Arrow functions and function expressions used as arguments (`.map()`, `.forEach()`, event handlers) are no longer flagged. Uses AST parent-walking, not name whitelists.
- **R1.2 — Default scope is public API surface only**: Only exported functions and public class methods are flagged at default scope. Private/protected/`#`-prefixed/`_`-prefixed methods are skipped.
- **R1.3 — Minimum-size gate**: Functions with body length < `docsMinLines` (default 5) are skipped.
- **R1.4 — `scope: "all"`**: Restores broader coverage minus callbacks. Named internal functions are flagged but anonymous callbacks are still skipped.
- **R1.5 — File-header checks default OFF**: `fileHeaders` (default `false`) replaces `requireFileDocs`. When enabled, barrel/index/test/migration/config files are excluded by `headerSkipGlobs`.
- **R1.6 — Audience-reason messages**: Messages state *why* a function is in scope (e.g., "exported function without JSDoc").
- **Deprecation**: `requireFileDocs` is deprecated in favor of `fileHeaders`. It maps to `fileHeaders` for back-compat but the combined default is `false` (off). `checkExportedOnly` is replaced by `scope`.

#### R2: Schema Analyzer

- **R2.1 — SQL-context-only extraction**: Table references are now extracted only from SQL-tagged templates (`` sql`...` ``), DB-call patterns (`db.exec(...)`, `db.query(...)`), and `.sql`/migration files. The 11 raw-regex scan-all-strings approach that caused ~4,500 false positives (including "the", "node:child_process" imports) has been replaced with AST-based detection.
- **R2.2 — File gate**: `.tsx` and `.ts` files without DB imports or DB-call patterns are never scanned for schema violations.
- **R2.3 — Template expression handling**: Dynamic prefixes (`` `${prefix}_builds` ``) resolve to wildcards for known-table matching. Fully-dynamic table names produce no false findings.
- **R2.4 — Unknown-table findings**: Report extracted name, SQL statement kind, call-site line (from AST location), and nearest known-table suggestions (Levenshtein ≤ 2).

#### R3: DRY Analyzer

- **R3.1 — Self-reference fix**: A code block can no longer match itself. Span-overlap check ensures `fileA !== fileB || (endA < startB || endB < startA)`.
- **R3.2 — Minimum block size 5 → 15**: `minLineThreshold` increased from 5 to 15. Short repeated blocks no longer produce false findings.
- **R3.3 — Rule-id split**: `dry/duplicate` (warning) for exact token-identical blocks (SHA-256 hash). `dry/structural-similarity` (suggestion) for identical token-type sequences with differing identifiers/literals.
- **Fingerprint warning**: The rule-id split changes fingerprints for previously-reported structural matches. `tasks.from_audit` treats them as new findings.

#### R4: Data Access Analyzer

- **R4.1 — Loop-query (N+1) detection**: Database queries inside `for`/`while`/`do` loops and iterator callbacks (`.forEach`/`.map`/`.filter` with `await`) are now detected via AST ancestor traversal. Each finding cites the innermost loop span + query call line (never line 1).
- **R4.2 — Nested-loop attribution**: Deeply nested loops note nesting depth in the finding message.
- **R4.3 — `directAccess` config**: When set to `"allow"`, `direct-sql` and `hardcoded-connection` violations are skipped. Supports Cloudflare Workers/D1 and similar platforms where direct connections are the documented pattern. Default is `"flag"`.
- **Fixed**: Node type checks corrected from PascalCase (`CallExpression`, `NewExpression`) to tree-sitter snake_case (`call_expression`, `new_expression`). Previously prevented `isFunctionCall` from ever matching.
- **`sql-injection-risk` demoted from `critical` to `warning`**: SQL injection detection uses AST-level heuristics (string concatenation in query construction, dynamic SQL patterns) without type information. These are high-signal but not proof of exploitable injection — flagged at `warning` rather than `critical` to keep `--fail-on critical` reserved for user invariants. See "Severity Overrides" below for restoring `critical`.

#### R5: SOLID Analyzer

- **R5.1 — Method-level cyclomatic complexity → `solid/method-complexity`**: Replaced the heuristic `calculateClassComplexity()` (`1 + 2×methods + 5×extends + Σ(lines/10)`) with true cyclomatic complexity per method via `adapter.getComplexity()`. Standalone functions are also checked. Severity: `warning`.
- **R5.2 — Class-level aggregation → `solid/class-size`**: Separate rule id for class-level metrics (`classMethodsThreshold`, default 15; `classAggregateComplexity`, default 100). Severity: `suggestion`.
- **Metric-semantics change**: Complexity numbers are fundamentally non-comparable across this release. The old heuristic produced inflated values unrelated to actual branching. All prior threshold configs and reports are non-comparable across this release. This is a larger user-facing change than the rule renames.
- **Deprecation**: `maxClassComplexity` is deprecated. Use `maxMethodComplexity` and `classAggregateComplexity` instead.
- **Fingerprint warning**: The rule-id split (`single-responsibility` → `solid/method-complexity` + `solid/class-size`) changes fingerprints. `tasks.from_audit` treats them as new findings.

#### R7: Severity Defaults

All severity values normalized. No class at `critical` — the `--fail-on critical` hook path is reserved for user invariants.

| Rule | Severity |
|------|----------|
| documentation/* (all) | suggestion |
| schema/unknown-table | suggestion |
| dry/duplicate | warning |
| dry/structural-similarity | suggestion |
| data-access/loop-query | warning |
| data-access/direct-access | suggestion |
| sql-injection-risk | warning |
| solid/method-complexity | warning |
| solid/class-size | suggestion |

#### R8: Regression Fixtures

19 synthetic test fixtures in `src/analyzers/__tests__/fixtures/spec-17/` with corresponding test file `spec-17.test.ts`. Each fixture cites its report section and exercises a specific noise-reduction rule.

#### Severity Overrides

A `severityOverrides` map in analyzer config allows restoring or adjusting any rule's severity without modifying code. This is the user path back for rules whose default severity changed in this release:

```json
{
  "analyzerConfigs": {
    "data-access": {
      "severityOverrides": {
        "sql-injection-risk": "critical"
      }
    }
  }
}
```

Keys are rule IDs, values are `critical | warning | suggestion`. Overrides apply to all violations after the analyzer runs — individual analyzers don't need to know about them. The mechanism lives in the `UniversalAnalyzer` base class, so all Universal analyzers inherit it.

#### Spec 11 Triage Flag

`sql-injection-risk` is flagged first-in-line for Spec 11 measurement. The heuristic AST-level detection (string concatenation in query construction) produces findings that are high-signal but unverified without type information. Spec 11 will measure true-positive rate on the ExcAlDraw and Gin corpora to calibrate whether the detection heuristics should be tightened or the severity should be re-escalated.

### Changed — Spec-16 R5.3: Config generator re-verification

- **All 12 generators standardized to npx-based stdio MCP transport**: Replaced fictional `/api/*` HTTP endpoints (e.g. `/api/cursor`, `/api/copilot`, `/api/codeium`, `/api/awsq`, `/api/aider`, `/api/jetbrains`) with the single standard pattern: `npx -y code-auditor-mcp --mcp-mode`. This reflects the actual MCP implementation and the post-SKILL.md ecosystem where every tool supports native MCP.
- **ClaudeConfigGenerator**: Updated from Claude Desktop to Claude Code. Uses `.mcp.json` with npx transport. Instructions include skill install and hook wiring.
- **CursorConfigGenerator**: Rewrote from fictional `/api/cursor/*` endpoints to `.cursor/mcp.json` with stdio MCP. Notes: Cursor skills are project-only; `afterFileEdit` hook is advisory (fire-and-forget).
- **CopilotConfigGenerator**: Rewrote from fictional `/api/copilot/*` endpoints to `.vscode/mcp.json` with stdio MCP.
- **CodeiumConfigGenerator**: Rewrote from fictional `/api/codeium/*` endpoints to `.windsurf/mcp.json` with stdio MCP.
- **AWSQConfigGenerator**: Rewrote from fictional `/api/awsq` endpoint to `.amazonq/mcp.json` with stdio MCP.
- **AiderConfigGenerator**: Rewrote from fictional `/api/aider` endpoint to `.aider.mcp.json` with stdio MCP.
- **JetBrainsConfigGenerator**: Rewrote from fictional `/api/jetbrains` endpoint to `.idea/mcp.json` with stdio MCP.
- **ContinueConfigGenerator**: Removed fictional `/api/continue` endpoint. Retained MCP stdio transport, simplified to `.continue/mcp.json`.
- **VSCodeConfigGenerator**: Standardized to npx-based stdio MCP transport, standard `mcpServers` object format.
- **ClineConfigGenerator**: Standardized to npx-based stdio MCP transport.
- **CodexConfigGenerator (NEW)**: Added `.codex/mcp.json` generator. Codex has blocking PostToolUse hooks (exit 2 replaces tool result with violation feedback).
- **GeminiConfigGenerator (NEW)**: Added `.gemini/mcp.json` generator. Gemini CLI has no edit hooks but supports SKILL.md and MCP.
- **ConfigGeneratorFactory**: Updated with new Codex and Gemini entries. Total 12 generators, all matching the support matrix.

## [3.0.6] — 2026-07-19

### Fixed

- **#85 — `audit --fail-on` missing**: The `audit` command (default command) now supports `--fail-on <severity>` for severity-gated exit codes. Exit code 2 when violations at or above the specified severity exist. Mirrors the existing behavior on `code-audit changed`.
- **#86 — `generate-config` output**: The `generate-config` command now generates `.codeauditor.json` (invariant rules config) instead of MCP tool host configurations. Non-interactive mode writes a scaffold template with example rules for all five rule kinds. Interactive mode (`--interactive`) walks through building rules one at a time via inquirer prompts.

## [3.0.5] — 2026-07-19

### Fixed

- **#82 — `dep:` search operator**: Module-level dependencies (package names like `react`) are now stored in the `function_dependencies` table during indexing. The `dep:` operator correctly finds functions that depend on a given package.
- **#83 — `file:` search operator**: GLOB patterns are now wrapped with `*...*` wildcards so relative paths correctly match against absolute paths stored in the database.
- **#84 — Nested/inner functions**: Functions declared inside function bodies now coexist correctly in the index. Previously, same-named functions at different lines in the same file would collide due to a unique constraint on `(name, file_path)` only. Schema migration v1→v2 adds `line_number` to the unique constraint so nested functions are stored as distinct entries.

## [3.0.4] — 2026-07-19

### Fixed

- **#77 — Populate relational/derived data during indexing**: The index sync path (`FunctionScanner.scanFunctions`) was a stripped-down duplicate of `extractFunctionsFromFile` that computed zero relational data — no `functionCalls`, `usedImports`, `unusedImports`, or `complexity`. This caused `function_calls` and `function_dependencies` tables to stay empty, `complexity` to always be 0, and `has_unused_imports` to always be 0 — breaking 5 of 11 search operators (`calls:`, `dep:`, `complexity:>`, `unused-imports`). Fixed by extracting `extractFunctionsFromSource(content, filePath, options?)` as the single canonical implementation and routing both the audit runner and index sync paths through it. Also added `calculateComplexity()` for all function types (function declarations, arrow functions, class methods) — previously only computed for React components.

## [3.0.3] — 2026-07-19

### Fixed

- **#73 — Silence DEBUG logging flood**: Removed unguarded `console.error` debug lines from `UniversalSOLIDAnalyzer`, `UniversalDocumentationAnalyzer`, `UniversalAnalyzer`, and `mcp-tools-shared.ts`. Audit output reduced from ~28,000 lines to ~17 lines. Remaining debug lines are properly gated by `IS_DEV_MODE`.
- **#74 — Fix report JSON inconsistencies**: `summary.totalFiles` was always 0 (wrong source field) and `summary.topIssues` was always empty (never computed). Fixed in both `mcpAuditJobs.ts` (`summarizeAnalyzerResults`) and `auditRunner.ts` (`generateSummary`). SARIF reconstruction path now reads `topIssues` from stored summary instead of hardcoding `[]`.
- **#72 — Doc vs reality**: Fixed flag and command mismatches in `SKILL.md` — `--json` flag and `--fail-on` flag syntax corrected to match actual CLI behavior.

### Changed

- **#75 — Path scoping**: Added `docs`, `specs`, `backup`, `backups` to `DEFAULT_EXCLUDED_DIRS` in `fileDiscovery.ts`. These directories are now skipped by default during full audits to reduce noise. Explicitly targeted files are still audited regardless.

## [3.0.0] — 2026-07-17

Complete re-architecture. The entire Spec 01–09 arc ships as a single breaking release. The individual spec-architected version increments (2.7.0 through 4.0.1) were never published to npm — this is publish point one.

### Spec 01: Dead Architecture Removal & Canonical Language Layer

- **Removed** archived code: legacy `src/analyzers/` implementations predating the functional analyzer pattern, dead config generators, and the dual entry-point tangle.
- **Established** `LanguageAdapter` as the single seam for language support. All analysis paths consume `LanguageAdapter`; no analyzer imports a language-specific parser directly.
- **Canonical language layer**: `src/languages/` with `LanguageRegistry`, adapter interface (`types.ts`), and one adapter per language.

### Spec 02: MCP Surface Consolidation

- **Breaking**: MCP tool names and entry points consolidated. Seven tools replace the previous fragmented surface.

| v2 tool | v3 tool / action |
|---------|-----------------|
| `start_audit` | `audit.run` |
| `audit_health` | `audit.health` |
| `search_code` | `search.query` |
| `find_definition` | `search.definition` |
| `sync_index` | `index.sync` |
| `generate_ai_config` | removed (CLI `generate-config` for host configs) |
| `get_workflow_guide` | `guide.get` |
| — (new) | `code_map.get` |
| — (new) | `tasks` (create, list, get, update, delete, from_audit) |
| — (new) | `config` (get, set, list, rules_list, rules_check) |

- **Single entry point**: `mcp.ts` as the sole MCP server entry; `cli.ts` for the CLI. `tool-registry.ts` dispatches all tool calls.
- **Fingerprint utility**: stable violation fingerprints for dedup across audit runs.

### Spec 03: SQLite Data Layer

- **Replaced LokiJS** with `better-sqlite3`. The code index, audit results, task list, and config all live in a single SQLite database at `<cwd>/.code-index/index.db`.
- **Replaced FlexSearch** with SQLite FTS5 for full-text search.
- **`content_hash`** added to `EnhancedFunctionMetadata` for diff detection.
- **QueryParser** compiles to SQL via `compileToSQL()`.
- **Migration**: existing LokiJS data is migrated automatically on first run.
- **Tasks survive index reset**: clearing the analysis index does not delete the task list.

### Spec 04: Diff-Scoped Auditing & Agent Hook Integration

- **`code-audit changed`** command audits only files modified since the last index sync.
- **Scope options**: `changed` (default), `git:<ref>`, `[paths...]`, `--stdin`.
- **Hook contract**: `--json`, `--quiet`, `--fail-on <severity>` flags. Exit code 2 on critical violations.
- **Claude Code hook recipe**: `PostToolUse` hook on Edit/Write pipes changed file paths to `code-audit changed --stdin --json --fail-on critical`.
- **Scoped result isolation**: `getMostRecentAuditResults` filters by scope.

### Spec 05: Custom Invariant Rules Engine

- **`.codeauditor.json`** in the project root defines project-specific rules enforced on every audit run.
- **Four initial rule kinds**: `import-ban`, `call-constraint`, `module-boundary`, `naming`.
- **JSON Schema** (`invariant-rules.schema.json`) validates rule configs on startup — bad globs, duplicate IDs, missing fields fail the audit rather than being silently skipped.
- **`config rules_list`** and **`config rules_check`** MCP actions introspect the active ruleset.
- **Rule engine** (`ruleEngine.ts`) runs rules per-file during audits, including diff-scoped runs.

### Spec 06: SARIF Output

- **SARIF formatter** (`sarifReportGenerator.ts`) emits SARIF 2.1.0 for GitHub Code Scanning.
- **CLI**: `code-audit -f sarif -o results.sarif`.
- **CI recipe**: GitHub Actions workflow uploads SARIF to CodeQL for PR annotations.
- **Diff-scoped SARIF**: `code-audit changed --scope git:origin/main -f sarif` with `--sarif-category` for scoped uploads.
- **Stable fingerprints** per violation for dedup in GitHub's SARIF consumer.

### Spec 07: Claude Code Plugin & Skill Packaging (A2 Rework)

- **Skill-first packaging** (A2): The plugin contains manifest, hooks, hook script, and skill. The bundled MCP server was stripped — the skill teaches the CLI; the MCP server remains the standalone path for shell-less hosts.
- **`plugin/.claude-plugin/plugin.json`**: manifest with name `code-auditor`, version synced to package.
- **Repo as marketplace**: `.claude-plugin/marketplace.json` at repo root. Install: `claude plugin marketplace add BenAHammond/code-auditor-mcp` → `claude plugin install code-auditor`.
- **`PostToolUse` hook** on Edit/Write: pipes edited file paths to `code-audit changed --stdin --json --fail-on critical`. Degrades cleanly (exit 0 with notice) when package not installed or no index exists.
- **SKILL.md** rewritten CLI-first: teaches `code-audit changed` before claiming work complete, semantic search operators, `tasks from-audit` remediation queue, and reading invariants at session start.
- **CLI parity subcommands** (A2 R2): `code-audit search`, `code-audit map`, `code-audit tasks` — thin argv adapters over the same service layer as MCP handlers.
- **Rule-kind reference file** in the skill folder documents all five rule kinds including `ast-pattern` (Spec 08).

### Spec 08: tree-sitter Migration & `ast-pattern` Rule Kind

#### tree-sitter Migration

- **Replaced TypeScript compiler API** with tree-sitter behind the `LanguageAdapter` interface. All 16 direct TS consumers migrated to `adapterBridge.ts`.
- **`typescript` moved to `devDependencies`** — the production build no longer depends on the TS compiler.
- **`adapterBridge.ts`**: synchronous facade over tree-sitter parsers — `getASTForFile()`, `walkAST()`, `findNodes()`, `calculateComplexity()`.
- **Real Go adapter**: `GoAdapter.ts` rewritten with `tree-sitter-go` WASM grammar. Previously returned empty ASTs; now parses actual Go source.
- **WASM grammars** shipped at `dist/grammars/` (tree-sitter-typescript, tree-sitter-javascript, tree-sitter-go). Zero native compilation required — `web-tree-sitter` runtime is pure JS.
- **Parser initialization**: `initParsers()` called once at CLI boot / MCP server start. `adapterBridge` throws if used uninitialized — a loud programmer error, never silent.
- **Complexity definition**: Now documented cyclomatic complexity — decision-point count (if, for, while, do, switch_case, ternary, `&&`, `||`) + 1. This is the canonical definition; previous TS-API-based numbers may differ slightly.

#### `ast-pattern` Rule Kind

- **New invariant rule kind**: `ast-pattern` — match AST node patterns in source using `@ast-grep/napi`.
- **Pattern syntax**: ast-grep patterns (e.g., `new Function($$$)` matches any `new Function(...)` call).
- **Language support**: `typescript` (via `tsx` parser), `javascript`. Go is not supported by `@ast-grep/napi` — rules targeting Go will skip gracefully.
- **Configuration fields**: `pattern` (required, non-empty), `language` (optional, defaults to `typescript`), `path` (optional file glob filter).
- **Dogfood rule**: This repo's `.codeauditor.json` includes a `no-new-function` ast-pattern rule banning `new Function()`.

### Spec 09: Positioning Rewrite

- **Repositioned** from "multi-language code quality auditor" to "architectural invariants and code quality analysis, enforced inside your AI agent's edit loop."
- **README rewrite**: 9-section structure, agent-loop-first framing. Invariant rules moved to flagship section. Every example reproducible against the shipped version.
- **Metadata**: `package.json` description and keywords updated. `server.json` description and version updated. `plugin.json` version synced.
- **GitHub About**: updated to the R1 positioning line.

### Mid-series note

The internal version increments spec-architected for individual specs (2.7.0, 3.0.0–4.0.1) were never published to npm. The last published version before this release was 2.6.2. This 3.0.0 release absorbs the entire nine-spec arc into a single breaking release per Amendment A1.

## [3.1.1] — 2026-07-20

### Spec 11: Analyzer Quality Evaluation

Empirical measurement of every built-in rule's precision on real code. Four phases across three corpora (code-auditor self-audit, Gin web framework, Excalidraw whiteboard).

#### R1: Findings Ledger

- **`src/ledger/`**: Per-corpus, per-run, per-rule precision/recall/F1 ledger stored in the code index database. Every audit run records which rules fired, how many findings each produced, and (once triaged) how many were true/false/TBU.
- **Delta tracking**: Between-run diffs show which rules gained or lost precision. Used to detect regressions from rule changes.

#### R2: Benchmark Corpus and Harness

- **`bench/corpus/`**: 26 fixture projects (one per analyzer rule), each with an `expected.json` ground-truth file. Fixtures are hand-crafted to exercise exactly one rule's detection logic.
- **`bench/runBench.ts`**: Harness computing per-rule precision, recall, and F1 against ground truth. Outputs `bench/results/latest.json`.
- **`bench/baseline.json`**: Frozen precision/recall/F1 snapshot. A regression gate (`bench/regression.test.ts`) fails the build if any rule's F1 drops more than 0.02 below baseline.
- **Non-English corpus**: Mixed Portuguese/German/Japanese identifiers testing provenance-based detection. Detection gaps between English and non-English corpora are release-blocking (Spec 21 amendment).

#### R3: Empirical Threshold Tuning

- **Threshold sweeps**: Each numeric threshold (`maxFunctionLength`, `maxParameters`, `classMethodsThreshold`, `maxMethodComplexity`, `classAggregateComplexity`) swept across 5–8 values on the self-audit corpus. Per-value precision and yield recorded.
- **`bench/results/sweep-report.md`**: Sweep results with recommended values. Applied to `DEFAULT_ANALYZER_CONFIGS` where precision improves without substantial yield loss.
- **`very-complex-method.ts`**: Added to the SOLID bench corpus to close a detection gap at the `classAggregateComplexity` threshold.

#### R4: Real-Corpus Triage

- **Three-corpus triage**: 691 self-audit findings, 205 gin findings, 1,747 excalidraw findings classified as true / false / true-but-useless with one-sentence rationales.
- **Classification principles**: Test fixtures are false positives by definition. Domain mismatch (SaaS rules on CLI tools) is false. TBU covers JSDoc-on-everything, internal-tool N+1, time-correlated git signals.
- **`bench/results/triage-report.md`**: Per-analyzer, per-rule precision and judged-true rates with root-cause analysis.
- **`bench/results/triage-classified.json`**: 691 classified findings with verdict and rationale.

#### R5: Mechanical Recalibration

Binding recalibration rules applied to the self-audit triage results:

| Condition | Action |
|-----------|--------|
| precision ≥ 0.95 AND judged-true ≥ 0.90 | Promote one severity tier |
| judged-true < 0.50 | Disable by default (`off`) |
| n < 10 judged findings (T+F) | Exempt (insufficient sample) |

**6 rules disabled** (`missing-org-filter`, `unknown-table`, `sql-injection-risk`, `loop-query`, `unfiltered-query`, `direct-sql`): Domain mismatch (SaaS tenant isolation on a CLI tool), dogfooding artifacts (the tool's own SQL-pattern constants detected as queries), or findings confined to test fixtures.

**3 rules promoted**: `single-responsibility` (warning → critical, precision 0.98), `solid/class-size` (suggestion → warning, precision 1.00), `dependency-inversion` (suggestion → warning, precision 1.00).

**Guard rails**: Minimum 10 judged findings before recalibration applies. One-tier promotion only (no suggestion → critical in a single step). Rules exempt from recalibration remain at their current severity with a note that the sample is too small.

**Implementation**: `severityOverrides` on the default `AuditConfig` object. The `UniversalAnalyzer` base class filters `'off'`-severity violations before reporting. Users can override any rule's severity in their own `.codeauditor.json`.

#### R6: Honest Documentation

- **Deterministic vs advisory split**: README now documents which rules are structural facts and which are heuristic signals. Every disabled rule names the corpus where it *would* be useful.
- **Recalibration disclosure**: README names the three measurement corpora, the recalibration rules, and the re-enable path (`severityOverrides`).
- **`'off'` severity**: Documented as the opt-out mechanism. Setting a rule to `"off"` removes it from audit output entirely.
- **`severityOverrides` on `AuditConfig`**: New top-level config field for global per-rule severity overrides. Applied before per-file path profile caps.

### Changed Files

| File | Change |
|------|--------|
| `src/ledger/findingsLedger.ts` | **New** — per-run, per-rule precision ledger |
| `src/ledger/delta.ts` | **New** — between-run delta computation |
| `bench/corpus/` | **New** — 26 per-analyzer fixture projects with `expected.json` |
| `bench/runBench.ts` | **New** — harness computing precision/recall/F1 |
| `bench/results/` | **New** — triage reports, recalibration table, sweep report |
| `src/types.ts` | `Severity` extended with `'off'`; `severityOverrides` added to `AuditConfig` |
| `src/languages/UniversalAnalyzer.ts` | Filter `'off'`-severity violations; preserve `errors` field |
| `src/config/defaults.ts` | `severityOverrides` in `getDefaultConfig()` with recalibration values |
| `src/analyzers/analyzerUtils.ts` | Severity maps include `off: 0` |
| `src/reporting/` (html, csv) | Severity maps include `off: 0` |
| `README.md` | Deterministic/advisory split; recalibration disclosure; re-enable path |
| `CHANGELOG.md` | Spec 11 entry (this section) |

## [3.1.1] — 2026-07-20

### Spec-18 R1/R6 follow-up: Baseline Fingerprint Scheme & Per-Analyzer Symbol Fixes

#### Baseline schemaVersion bump (v1 → v2)

- **schemaVersion 2**: Baseline fingerprint scheme revised for collision-resistant per-analyzer symbols.
- **Forward-compatibility**: v1 baselines are rejected with a clear message directing users to re-snapshot (`code-audit baseline`).
- **`missing-schemas`**: Single-fire config gate → `top-level:missing-schemas`.

#### Schema analyzer symbol overhaul

All three schema rules now use enclosing-function + ordinal symbols, matching the data-access analyzer scheme:

- **`sql-injection`**: Per-call-site regex detection with global matching; each match gets `{enclosingFn}:sql-injection` symbol (with ordinal for multiple matches in the same function).
- **`n-plus-one`**: `.map()`, `.forEach()`, and `for(...)` loop context detection around `.query()`/`.execute()` call sites; each gets `{enclosingFn}:n-plus-one` symbol with ordinal disambiguation.
- **`missing-schemas`**: Gate violation uses `top-level:missing-schemas` symbol.

Helpers added to `UniversalSchemaAnalyzer`:
- `findClosestNodeAt(root, location, adapter)` — finds deepest AST node containing a source position
- `findEnclosingFunctionName(node, adapter)` — walks parent chain to find enclosing function/method name
- `getNodeName(node, adapter)` — extracts human-readable name from AST node

#### Cross-surface fingerprint consistency

- **`projectTasks.ts`** (`from_audit`): Replaced divergent inline symbol extraction with canonical `extractSymbol()` from `symbols.ts`. The previous inline chain used a different priority order (`className` before `functionName`) and was missing `methodName` and `name` fields.
- **Cross-surface test** (`baseline.test.ts`): Replaced tautology test (comparing `fingerprint()` with itself) with proper cross-surface verification — creates Violation objects with diverse symbol-field configurations and verifies `extractSymbol()` + `fingerprint()` produce identical, stable hashes through all three pathways (baseline matching, from_audit task creation, SARIF output).

#### Spec 20 stray files removed

Stray Spec 20 files (`profileResolver.ts`, `profile.test.ts`, spec doc) removed — they imported nonexistent types from `types.ts` and had no git history. Spec 20 will be implemented under its own proper plan review.

### Spec-19 Corrective Batch — July Close-Out

#### Item 1: Real Oracle Fixtures

Replaced the generic `oracle-rerun.test.ts` suite with 27 standalone fixture files, each structurally equivalent to the cited recall-corpus code. The 30-test suite (27 item tests + 3 extras) passes with the documented split: 13 fire, 17 silent (including 2 retired rules).

#### Item 2: method-complexity R1 Diagnosis

The per-node-shape complexity measurement (Spec-19 R1) fixed the class of false positives where complexity-1 functions containing `.map()` callbacks and SQL-query patterns were miscomputed as high complexity, including the "hero-repo.ts:83" repository-method shape — a single `db.query()` + `.map()` normalizer that the old walker over-counted by descending into callback AST subtrees. The Σ(lines/10) heuristic theory floated in the first close-out summary was wrong: that heuristic had already been replaced by Spec-17 R5 before the 3.1.1 triage that caught these findings — it cannot have caused complexity-1 findings observed on 3.1.1. Spec-19 R1's callback-descending walker fix is the correct diagnosis.

#### Item 3: n-plus-one / loop-query Rule Consolidation

The schema analyzer's regex-based `n-plus-one` rule and the data-access analyzer's AST-based `loop-query` rule both detected the same defect (N+1 database queries inside loops/map callbacks). Consolidated to a single emitter: the data-access analyzer's `loop-query` rule, which uses tree-sitter AST traversal for accurate loop-detection rather than 500-character text-window heuristics. The schema analyzer's `checkNPlusOne()` method and the `n-plus-one` rule ID have been retired. `data-access/loop-query` is now the canonical rule for N+1 query detection.

**Migration note**: Previously-baselined `n-plus-one` findings will churn to "fixed" / "new: `loop-query`" on the next audit run after upgrading — one-time noise. Users with `severityOverrides['n-plus-one']` must rename the key to `loop-query`:

```json
// Before (schema analyzer, retired):
{ "analyzerConfigs": { "schema": { "severityOverrides": { "n-plus-one": "critical" } } } }

// After (data-access analyzer, canonical):
{ "analyzerConfigs": { "data-access": { "severityOverrides": { "loop-query": "critical" } } } }
```

#### Item 4: Structural Similarity Contract

Structural similarity detection (`dry/structural-similarity`) remains **default-off** (`checkStructuralSimilarity: false`). The oracle suite confirms this contract: item 26 (CRUD handlers) produces 0 violations with defaults; item 27 (API version routers) fires at `suggestion` severity when enabled — confirming the strategist-manager shape is correctly detected when the user opts in. Both pass at HEAD.

#### Item 5: Hook-Script Transcripts from Foreign cwd

All three hook adapters verified as correctly forwarding the project root when invoked from a foreign cwd (a directory different from the project being audited):

- **`hook-audit.sh`** (Claude Code PostToolUse): Passes `-p "${CLAUDE_PROJECT_DIR}"` — the Claude Code runtime forwards `CLAUDE_PROJECT_DIR` on every hook invocation. Transcript confirms `projectRoot` resolves to the project, not the hook launch cwd.
- **`cursor.ts`** (`code-audit cursor-hook`): Priority chain `event.cwd` → `CLAUDE_PROJECT_DIR` → `process.cwd()`. Native Cursor supplies the correct `cwd` in the stdin event; Claude Code compat mode supplies `CLAUDE_PROJECT_DIR`. `workspace_roots` from the Cursor common schema is available but `event.cwd` (the hook-specific working directory) is the correct primary source — it points to the project root in single-root workspaces. Covered by 3 test cases in `cursor.spec.ts`.
- **`codex.ts`** (`code-audit codex-hook`): **Defect fixed** — was using `CLAUDE_PROJECT_DIR → process.cwd()` fallback, which is wrong for Codex-native invocations because Codex hooks don't set `CLAUDE_PROJECT_DIR`. Codex's common payload carries `cwd` (learn.chatgpt.com/docs/hooks). Resolution order is now `event.cwd → CLAUDE_PROJECT_DIR → process.cwd()` — matching the cursor.ts payload-first pattern. Refactored to export `processCodexEvent()` and `formatCodexFeedback()` for testability. New `codex.spec.ts` with 17 tests covering empty stdin, invalid JSON, no file path, critical → exit 2, warning → advisory, audit-throw → never-wedge, foreign cwd (`CLAUDE_PROJECT_DIR`), cwd fallback, `tool_input.path` fallback, payload-first resolution (`event.cwd`), env fallback when no `event.cwd`, and process.cwd() last resort. All 42 hook tests pass (25 cursor + 17 codex).

Real-payload transcripts with `event.cwd` in the Codex payload (no `CLAUDE_PROJECT_DIR` set) confirm all three hooks load the correct project root, code index, and config.

#### Item 6: Version Reconciliation

All corrective batch items (1–6) were developed on version 3.1.1 (the post-Spec-17 release baseline) on the `main` branch. No version discrepancy exists between `package.json` (3.1.1) and the CHANGELOG. Spec files reference planned ship versions (spec-04: v3.2.0, spec-05: v3.3.0, spec-11: v3.2.0) that were planning projections written ahead of implementation — the actual release cadence bundled multiple specs into fewer releases. Specs never touch version fields per the goal doc; the canonical version lives in `package.json` alone. The accumulated close-out changes are staged for the next release which should bump to at least 3.2.0 given the rule-ID consolidation (`n-plus-one` → `loop-query`), fingerprint-scheme changes, and hook-adapter refactoring included in this batch.
