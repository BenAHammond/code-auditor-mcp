# Invariant Rule Kinds

Seven rule kinds are available in `.codeauditor.json`. Rules are validated at startup — bad configs fail the audit, not silently skipped.

## Rule Kinds

### `import-ban`

Prevent importing a given module (glob) from any file, unless the importing file matches an `except` path glob.

```json
{
  "id": "no-lodash",
  "kind": "import-ban",
  "severity": "critical",
  "module": "lodash",
  "message": "Use native ES2022+ equivalents instead of lodash"
}
```

With exceptions:
```json
{
  "id": "no-moment",
  "kind": "import-ban",
  "severity": "severe",
  "module": "moment",
  "except": ["src/legacy/**"],
  "message": "Use date-fns or Temporal. Moment is only allowed in legacy code."
}
```

Scoped to one language's module system with `language` (`typescript` covers .ts, .tsx, .js and .jsx; also `go`, `lua`). A name two languages share names different modules: Node's `path` is not Go's.
```json
{
  "id": "node-path-prefix",
  "kind": "import-ban",
  "severity": "high",
  "module": "path",
  "language": "typescript",
  "message": "Import node:path, not path."
}
```

### `call-constraint`

Allow or deny callers of a function. Exactly one of `allowFrom` or `denyFrom` must be specified.

```json
{
  "id": "eval-only-in-dev",
  "kind": "call-constraint",
  "severity": "critical",
  "callee": "eval",
  "allowFrom": ["src/dev-tools/**"],
  "message": "eval() is forbidden outside dev tools"
}
```

```json
{
  "id": "no-eval-in-prod",
  "kind": "call-constraint",
  "severity": "critical",
  "callee": "eval",
  "denyFrom": ["src/production/**", "src/server/**"],
  "message": "eval() is not allowed in production code"
}
```

The `callee` field can include a file path qualifier: `"src/utils/security.ts#sanitizeInput"` restricts the rule to calls to `sanitizeInput` only from that specific file.

### `module-boundary`

Files matching the `from` glob may not import from files matching the `to` glob.

```json
{
  "id": "ui-no-db",
  "kind": "module-boundary",
  "severity": "critical",
  "from": "src/ui/**",
  "to": "src/database/**",
  "message": "UI layer must not import from database layer. Use the API layer."
}
```

```json
{
  "id": "shared-no-features",
  "kind": "module-boundary",
  "severity": "severe",
  "from": "src/shared/**",
  "to": "src/features/**",
  "message": "Shared modules must not depend on feature modules."
}
```

### `naming`

Exported symbols in files matching the `path` glob must match the `exports` regex pattern.

```json
{
  "id": "hooks-prefix",
  "kind": "naming",
  "severity": "severe",
  "path": "src/**/use*.ts",
  "exports": "^use[A-Z]",
  "message": "Custom hooks exported from hook files must start with 'use' followed by an uppercase letter."
}
```

```json
{
  "id": "constants-upper",
  "kind": "naming",
  "severity": "high",
  "path": "src/**/constants.ts",
  "exports": "^[A-Z][A-Z0-9_]*$",
  "message": "Exported constants should use UPPER_SNAKE_CASE."
}
```

Optional `exportKinds` limits the rule to exports of those kinds: `react-component`, `hook`, `function` (the kinds `conventions propose` and `init` mine per). Exports outside the list, including constants, types and classes, are not judged:

```json
{
  "id": "components-pascal",
  "kind": "naming",
  "severity": "high",
  "path": "src/components/*",
  "exports": "^[A-Z][a-zA-Z0-9]*$",
  "exportKinds": ["react-component"],
  "message": "Exported components are PascalCase; hooks and constants beside them are not judged."
}
```

### `ast-pattern`

Match AST nodes using [ast-grep](https://ast-grep.github.io/) pattern syntax. Uses `@ast-grep/napi` to parse source per-file and find pattern matches. Optionally restrict to files matching `path` and/or a specific `language`.

```json
{
  "id": "no-new-function",
  "kind": "ast-pattern",
  "severity": "critical",
  "pattern": "new Function($$$)",
  "message": "new Function() is eval-by-another-name — forbidden in this codebase"
}
```

With language and path constraints:
```json
{
  "id": "no-console-log-ts",
  "kind": "ast-pattern",
  "severity": "severe",
  "pattern": "console.log($$$)",
  "language": "typescript",
  "path": "src/production/**",
  "message": "Remove console.log before merging to production code."
}
```

`$$$` matches zero or more nodes (like `...` in rest patterns). `$$$ARGS` is a named meta-variable. See the [ast-grep pattern guide](https://ast-grep.github.io/guide/pattern-syntax.html) for full syntax.

### `style-mechanism`

Enforce which styling mechanisms are allowed in files matching an optional `path` glob. A style declaration using an unapproved mechanism is flagged.

```json
{
  "id": "tailwind-only-in-components",
  "kind": "style-mechanism",
  "severity": "severe",
  "allow": ["tailwind"],
  "path": "src/components/**",
  "message": "Only Tailwind utilities in src/components/ — use the project's CSS modules elsewhere"
}
```

`allow` lists the permitted mechanisms (`tailwind`, `css-modules`, `styled-components`, `inline`, `css`). `path` is optional — omit it to apply the rule to every file.

### `no-raw-values`

Require designated CSS properties to reference a design token instead of a raw value. A declaration whose normalized value has no token reference (and is not in `allowValues`) is flagged.

```json
{
  "id": "no-raw-colors-in-pages",
  "kind": "no-raw-values",
  "severity": "severe",
  "properties": ["color", "background-color"],
  "allowValues": ["inherit", "transparent"],
  "path": "src/pages/**",
  "message": "No raw colors in src/pages/ — use design tokens"
}
```

`properties` lists the CSS properties to check. `allowValues` names values that are always permitted without a token reference. `path` is optional.

## Severity Levels

Severity is urgency, not permission. There are three levels, and the axis is
*how fast a reading bites you*:

| Severity | What it means |
|----------|---------------|
| `critical` | Already wrong in production, or will fail when this code runs |
| `severe` | A real defect that has not bitten yet |
| `high` | Correct, but it does not match a convention |

`critical` and `severe` are defects; `high` is a convention reading — the
code works, but it deviates from a documented norm (docs, style, naming).
Every severity blocks by default. The edit hook gates on any finding from any
rule — there is no non-blocking tier and no per-rule opt-in. An `high`
finding blocks the edit exactly like a `critical` one; urgency only sets the
order you fix things, never whether they gate.

> **Severity ranks urgency, never whether a finding is real.** `high` is
> not a "noise" tier — a convention reading still blocks the edit until it is
> resolved or the rule that produces it is edited in `.codeauditor.json`. There
> is no "waive" — a finding leaves the queue only by being resolved or by
> changing the rule that fires it. The `next-file` queue orders work worst-first;
> that ordering is triage, not permission — a finding that surfaces later in the
> queue still gates. Documentation findings ship at `high`: missing JSDoc is
> a maintainability convention, not a runtime defect — but it still blocks.

A fourth channel, **diagnostic**, sits outside the severity ladder. It is not a
severity tier: it carries tool-failure and coverage notices (`engine-error`,
`config-error`, `undefined-class-disabled`) that are surfaced regardless of
`--fail-on` and never counted as findings.

## Validation

Rules are validated against `invariant-rules.schema.json` on startup. Common errors:

- **Missing required field**: each kind has required fields (e.g., `import-ban` requires `module`)
- **Invalid severity**: must be one of `critical`, `severe`, `high`
- **Invalid kind**: must be one of the seven kinds above
- **Both allowFrom and denyFrom**: `call-constraint` requires exactly one
- **Empty pattern**: `ast-pattern` requires a non-empty `pattern` string
- **Invalid language**: `ast-pattern` language must be `typescript`, `javascript`, or `go`

Run `code-audit config rules-check` to validate `.codeauditor.json` after editing it.
