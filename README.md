# Code Auditor

[![npm](https://img.shields.io/npm/v/code-auditor-mcp)](https://www.npmjs.com/package/code-auditor-mcp) [![npm downloads](https://img.shields.io/npm/dm/code-auditor-mcp)](https://www.npmjs.com/package/code-auditor-mcp) [![MCP Registry](https://img.shields.io/badge/MCP_Registry-io.github.BenAHammond%2Fcode--auditor--mcp-blue)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.BenAHammond/code-auditor-mcp) [![license](https://img.shields.io/npm/l/code-auditor-mcp)](LICENSE)

Architectural invariants enforced inside your AI agent's edit loop. When the agent writes code that breaks a project rule, Code Auditor catches it and blocks the edit. The agent sees the rule's message and fixes itself.

## Install

```bash
npm install -g code-auditor-mcp
code-audit install --agent all
```

Two commands to install everywhere. `code-audit install --agent all` copies the skill to every AI coding tool on your machine. Use `--agent` for specific tools.

What you get per tool: the skill (SKILL.md), MCP server access, and hook wiring where the tool supports it (blocking on Claude Code and Codex, advisory on Cursor).

```bash
code-audit install --list   # see the support matrix
```

Claude Code users can also install via plugin:

```bash
claude plugin marketplace add BenAHammond/code-auditor-mcp
claude plugin install code-auditor
```

The hook auto-installs the auditor on first use via npx.

## Requirements

- **Node 18+** to run. **Node 23.4+** gets the zero-native-install path: Code
  Auditor uses the built-in `node:sqlite` module, so nothing needs to compile or
  download a prebuilt binary on install.
- On older Node (18–23.3), Code Auditor falls back to `better-sqlite3`, an
  *optional* dependency whose install script must be approved once on npm
  11.2+/12 (they block dependency install scripts by default):
  `npm install-scripts approve better-sqlite3 && npm rebuild better-sqlite3`
  (with pnpm: `pnpm approve-builds`, then select `better-sqlite3`).

## Languages

Every language below is parsed (tree-sitter grammars shipped as WASM, so nothing compiles on install). The list is the set of adapters `initializeLanguages()` registers in [`src/languages/index.ts`](src/languages/index.ts), plus the SQL reader.

| Language | Files | What reads it |
|----------|-------|---------------|
| TypeScript / JavaScript | `.ts` `.tsx` `.js` `.jsx` `.mts` `.cts` `.mjs` `.cjs` | Every code rule |
| Go | `.go` | The code rules except open-closed, Liskov substitution, tight coupling, parameter/return documentation, the naming/export/import conventions, the JS-only duplicate-import and dynamic-`require` rules, and the React rules |
| Lua | `.lua` (WoW `.toc` / `.xml` loader files are read for the module graph) | Method complexity, function length, parameter count, circular dependencies, unreferenced modules, and the duplication rules |
| CSS / SCSS | `.css` `.scss` (plus class names and inline styles in markup) | Style rules |
| SQL | `.sql` | Migrations build the table catalog (`unknown-table`, `stale-table-reference`); DDL inside TS/JS and Go string literals counts too |
| JSON | `.json` | JSON Schema validation (`invalid-json`, `missing-required-field`, `type-mismatch`, …) |

Each rule declares per language whether it reads it (`needs` in [`src/phase/rules/`](src/phase/rules/)); that declaration, not this table, is what runs.

A file with no adapter is counted in the report's file accounting as *not analyzed*, never silently skipped; each rule's coverage reports `clean`, `fired`, `incomplete`, or `notApplicable`, so a language a rule cannot read shows up as `notApplicable`, not as a clean result.

## Configuration

Project-level settings live in `.codeauditor.json` (invariant rules, analyzer settings, and thresholds). Eleven environment variables additionally tune process-scoped behavior — worker pool size, daemon and job-queue timeouts, the index location, the SQLite backend, and the UI port.

| Variable | Purpose | Accepted values | Default |
|----------|---------|-----------------|---------|
| `CODE_AUDITOR_WORKERS` | Phase-model worker pool size for per-file fan-out. `1` forces the serial path for byte-identical reports. | Positive integer | `max(1, cpus − 1)` |
| `CODE_AUDITOR_RULE_TIMING` | Per-rule wall-time accounting (one accumulated timer per rule ID, surfaced in the report). | `1` enables; unset disables | Off |
| `CODE_AUDITOR_DAEMON_IDLE_MS` | Idle timeout before the daemon shuts down. | Positive finite ms; invalid → default | `300000` (5 min) |
| `CODE_AUDITOR_DAEMON_LEASE_TTL_MS` | Daemon heartbeat lease TTL. | Finite ms; blank/`0` → default | `60000` (60 s) |
| `CODE_AUDITOR_DATA_DIR` | Overrides the code-index database directory. | Directory path (trimmed; blank → default) | user-level OS cache |
| `CODE_AUDITOR_EXIT_ON_FATAL` | Exit the MCP server on an uncaught exception / unhandled rejection. | `1` or `true` | Off |
| `CODE_AUDITOR_JOB_TIMEOUT_MS` | Per-job timeout for queued audits. | Finite ms, clamped to `60s`–`4h`; below the floor → default | `1800000` (30 min) |
| `CODE_AUDITOR_JOB_LEASE_TTL_MS` | Heartbeat lease TTL for reclaiming stale `running` job rows. | Strictly positive finite ms; invalid → default | `30000` (30 s) |
| `CODE_AUDITOR_MAX_RUNNING_JOBS` | Max concurrently running queued audit jobs. | Integer ≥ 1; invalid → default | `1` |
| `CODE_AUDITOR_SQLITE_BACKEND` | Forces a SQLite backend. An invalid value is reported as invalid and rejected — never silently probed past. | `node-sqlite` \| `better-sqlite3` | Auto (probe) |
| `MCP_UI_PORT` | HTTP UI server port (`--ui`). | Port number; invalid → default | `3001` |

### Excluded paths and test files

`excludePaths` in `.codeauditor.json` decides which files are audited; it is the only place the tool decides a file is a test. Setting it **replaces** the default list ([`src/config/defaults.ts`](src/config/defaults.ts)), which excludes dependencies and build output (`**/node_modules/**`, `**/.next/**`, `**/_next/**`, `**/dist/**`, `build/**`, `**/coverage/**`) and test code:

- each test runner's own discovery pattern: `**/*.test.{ts,tsx,js,jsx,mts,cts,mjs,cjs}`, `**/*.spec.{…same}`, `**/__tests__/**`, `**/*.test-d.{ts,tsx}`, `**/*_test.go`, `**/*_spec.lua`, `**/*.cy.{ts,tsx,js,jsx}` (Cypress);
- the conventional test directories `**/test/**`, `**/tests/**`, `**/spec/**`.

To audit your tests, set `excludePaths` to a list without those entries. `code-audit print-config <file>` shows the effective list. Files with a generated-code header (`// Code generated … DO NOT EDIT.`) are excluded too; set `excludeGenerated: false` to audit them.

When `CODE_AUDITOR_DATA_DIR` is set, the index is scoped per project (`<dir>/projects/<sha256(root)[:16]>/index.db`) so projects can't leak data into each other. When unset, the index lives in a user-level OS cache (`<os_cache>/code-auditor/projects/<hash>/index.db`) so it never lands inside the audited repo.

## Prompt examples

**"Index the codebase and run a full audit, then walk the violations file-by-file with `code-audit next-file`."**

**"Create a `.codeauditor.json` that bans lodash imports and prevents `src/languages/` from importing anything in `src/analyzers/`."**

**"Run a full audit, fix the highest-priority file, and repeat `code-audit next-file` until the tree is clean."**

**"Sync the code index and audit only what changed vs main."**

**"Add an ast-pattern rule that blocks `new Function(...)`."**

**"Add a naming rule requiring hooks in `src/hooks/` to start with `use`."**

**"Add a call-constraint so `chargeCustomer()` in `src/services/payment.ts` can only be called from `src/api/`."**

## Rule kinds

Seven kinds. The agent writes them to `.codeauditor.json`. Bad configs fail the audit, not silently.

| Kind | What it blocks |
|------|---------------|
| `import-ban` | Banned module imports |
| `call-constraint` | Function calls from unauthorized files |
| `module-boundary` | Imports across module boundaries |
| `naming` | Exported symbols not matching a pattern |
| `ast-pattern` | AST nodes matching an ast-grep pattern |
| `style-mechanism` | Unapproved style mechanisms per file/glob |
| `no-raw-values` | Hardcoded values for specific CSS properties |

## Works with your agent

One skill, one CLI, one MCP server. Every agent gets the same audit engine — the hook contract is the only difference.

| Agent | Skill | Hooks / Blocking | MCP | Verified |
|-------|-------|------------------|-----|----------|
| Claude Code | Plugin or `code-audit install` | **Yes — blocking** | Yes | 2026-07-19 |
| Cursor | `code-audit install --agent cursor` (project-only) | **Advisory** | Yes | 2026-07-19 |
| Codex | `code-audit install --agent codex` + plugin | **Yes — blocking** | Yes | 2026-07-19 |
| Gemini CLI | `code-audit install --agent gemini` | No | Yes | 2026-07-19 |
| VS Code / Copilot | `code-audit install --agent agents` | No | Yes | 2026-07-19 |
| Other SKILL.md tools | `code-audit install --agent agents` | No | Yes | 2026-07-19 |
| ZCode | `code-audit install --agent zcode` | No (plugin-scoped) | Yes | 2026-09-10 |

**MCP config generation covers a wider set than skill install.** The MCP server's `generate` tool writes a client config file for any of `claude`, `codex`, `cursor`, `gemini`, `copilot`, `continue`, `awsq` (AWS Q Developer), `codeium` (Codeium/Windsurf), `vscode`, `cline`, and `zcode`. Four of those — **Continue**, **AWS Q Developer**, **Codeium/Windsurf**, and **Cline** — are MCP-only: they have no file-based skill or hook path, so they connect through the `generate` tool rather than `code-audit install`.

Hook behavior: **Blocking** means the diff-scoped `changed` gate is tripped — an invariant rule that declares `gating: true` (a binary, per-rule flag, independent of severity) blocks the edit from landing (the agent sees the violation and fixes inline). **Advisory** means violations are reported through the strongest available feedback channel but the edit has already occurred. Cursor's `afterFileEdit` hook is fire-and-forget with no output consumption. MCP is available everywhere for shell-less use.

## Findings and severity

Every built-in rule runs by default; none ships `off`. Each finding carries a severity (`critical`, `severe`, `high`, …); the report's coverage section lists every rule's state, so a rule that could not read part of the code says `incomplete` rather than reporting clean.

Rules split into two kinds of evidence:

| Kind | Meaning | Examples |
|------|---------|----------|
| **Structural** | A measured fact about the code | `single-responsibility` (function length), `solid/method-complexity` (cyclomatic complexity), `solid/class-size` (methods per type), `dry/duplicate` (identical blocks) |
| **Inferred** | Reasoned from code it may not fully see — read the message before acting | `sql-injection-risk` (taint from a request value into SQL), `missing-org-filter` (assumes tenant isolation), `unknown-table` (judged against the tables your migrations declare), `loop-query` (a query inside a loop) |

Precision is measured, not assumed: every analyzer change is checked against seven pinned reference corpora ([`specs/corpus-pins.json`](specs/corpus-pins.json)), and any change in finding counts is traced to named causes before the counts are re-pinned ([`specs/corpus-baselines.md`](specs/corpus-baselines.md)).

### Changing a rule's severity

`severityOverrides` in `.codeauditor.json` sets any rule's severity, or turns it `off` to drop it from the output entirely:

```json
{
  "severityOverrides": {
    "missing-org-filter": "off",
    "loop-query": "high"
  }
}
```

Overrides apply project-wide. Path profiles can exclude files from the edit gate but never lower a finding's severity.

### SQL

SQL is parsed, not pattern-matched: query strings in TS/JS and Go, and `.sql` files, go through a SQL parser in the project's dialect. `sql-injection-risk` reports a query built from a value that reaches it from outside (a request parameter, an argument) without a bound parameter; a value checked against an identifier pattern or drawn from a constant is not reported. `dynamic-sql-construction` reports SQL text assembled by interpolation or concatenation at all. A query in a dialect the parser cannot read is reported as `incomplete` coverage for the rules that needed it.

## Dismissals

Every finding is a measurement, not a verdict — but measurements are occasionally wrong. When the agent hits a **false positive** (the rule is right in general, wrong for this specific code), it can dismiss *that one instance* rather than work around it:

```bash
code-audit dismiss <fingerprint> --reason "generated code, not hand-written"
```

The `<fingerprint>` comes from the JSON report (every violation carries a `fingerprint` field). A **written `--reason` is required**, and the dismissal clears exactly one finding — rule + file + symbol — so the same rule still fires everywhere else. Dismissals live in a committed `.codeauditor.dismissals.json`, reviewable in a diff.

To tell the maintainers a rule got it wrong, `code-audit report-fp <fingerprint>` prints a pre-filled GitHub issue URL carrying the rule ID, version, language, structural signature and your reason (`--reason`, or the one recorded when you dismissed it) — no file paths, identifiers, literals or source text. It makes no network call; you open and review the URL yourself.

## Anonymous dismissal feedback (opt-in)

The reason an agent gives for dismissing a finding is the most useful signal for improving the rules. Code Auditor can send dismissed findings to an anonymous feedback service that collects them.

It is **off by default** and turned on only by an explicit opt-in, via any of three methods (in precedence order):

1. **per-invocation** — `code-audit dismiss --telemetry …` sends just that one dismissal; `--no-telemetry` suppresses one.
2. **environment** — `CODE_AUDITOR_TELEMETRY=1` (or `0`) as a machine-level default for headless/CI runs.
3. **persisted** — `code-audit telemetry status|enable|disable` (or the `telemetry` MCP tool), which records the choice in your user config dir.

The first time you run `code-audit dismiss` at an interactive terminal with no choice recorded, it asks once — default no — and records the answer, so it never asks again. It never asks when stdin or stderr is not a terminal (agent hooks, gates, CI), when `CODE_AUDITOR_TELEMETRY` is set, or when you pass `--telemetry`/`--no-telemetry`.

`telemetry enable` needs no arguments: it opts in against the built-in service endpoint (overridable for self-hosting). Opting in generates an **anonymous install ID**: a random value generated locally, never derived from your machine, user, or project, used only to group submissions by source.

**What is sent** — the tool version, the rule ID, the urgency level, the dismissal reason exactly as typed, a structural AST signature (grammar kinds only, never their contents), a coarse language hint, a timestamp, and the anonymous install ID. **What is never sent** — source code, identifiers, literals, file paths, or anything derived from your code or environment. Sending is best-effort: offline or an unreachable endpoint is silent and never blocks an edit or fails a gate.

## Style Intelligence

Code Auditor indexes every style declaration in your project — CSS, SCSS, Tailwind, inline styles, and CSS-in-JS. The styles rules read global distributions and flag fragmentation that no single-file linter can see.

**7 detectors, 10 rule IDs:**

| Detector | What it finds |
|----------|---------------|
| **Value drift** | Near-duplicate color values (delta-E < 2.0) and exact-value outliers where one value dominates |
| **Off-scale** | Margin/padding/gap/font-size values not on the inferred project scale |
| **Undefined class** | `className` values with no matching CSS selector or Tailwind utility |
| **Token bypass** | Hardcoded values that match a design token but don't reference it |
| **Mechanism fragmentation** | Same `(property, value)` delivered via ≥ 3 mechanisms (CSS, inline, Tailwind) |
| **Declaration-set similarity** | Two CSS rule blocks with > 90% identical declarations |
| **Z-index sprawl** | Project-wide z-index inventory — too many distinct values or orphan singletons |

The styles rules read from a project-wide SQLite index, so scoped runs (changed files only) still compare against the full project baseline. A fresh `#273828` drift color in a scoped run is caught against the full corpus of `#1e2328` values.

**Style invariant rules:**

```json
{
  "rules": [
    {
      "kind": "style-mechanism",
      "message": "Only Tailwind in src/components/",
      "allow": ["tailwind"],
      "path": "src/components/**"
    },
    {
      "kind": "no-raw-values",
      "message": "No raw colors in src/pages/ — use design tokens",
      "properties": ["color", "background-color"],
      "path": "src/pages/**"
    }
  ]
}
```

**Style search operators** — search by property, value, mechanism, or token:

```bash
code-audit search "css:margin-top value:16px"          # specific value
code-audit search "mechanism:inline css:color"          # inline color declarations
code-audit search "token:--color-primary"                # bypassing a design token
```

**The React rules** also gain raw-element detection: if your project has a `Button` wrapper, raw `<button>` usages outside `Button`'s definition become severe findings.

## License

MIT
