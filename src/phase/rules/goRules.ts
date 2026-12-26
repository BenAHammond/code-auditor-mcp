/**
 * Spec 68 §9 — the five Go non-SOLID rules, migrated to `analyze(ctx)`.
 *
 * These were the `imports` / `errors` / `goroutines` / `channels` arms of the
 * former Go subprocess. Each re-homes the subprocess's *verdict*
 * — the pure predicate over its extracted inputs — onto a plain-data fact the
 * corresponding §9 producer built where the AST still lived:
 *
 *   - `import-organization` reads `imports` (the `alias`-carrying Go arm) and
 *     re-runs `firstImportGroupViolation` (stdlib 0 / third-party 1 / local 2,
 *     one finding per file at the first out-of-group import);
 *   - `import-style` reads `imports` and re-runs the dot-import filter
 *     (`alias === '.'`, one finding per dot import);
 *   - `error-handling` reads `error-bindings` and re-runs `functionDropsError`
 *     (an `err` binding whose next use is a reassignment, not a check);
 *   - `concurrency` reads `concurrency-primitives` and reports each
 *     goroutine literal's unordered write to a captured variable;
 *   - `channel-deadlock` reads `channel-operations` and re-runs
 *     `deadlockChannel` (no `go` and an unbuffered channel with >= 2 ops).
 *
 * No AST, no adapter, no subprocess reaches a rule. Severities and messages are
 * hardcoded here: the Go binary never consulted a TS config key, and the registry
 * entry carries no `severity` (the subprocess chose it) — so these definitions,
 * not `META`, own them. The emitted messages are the Go binary's verbatim text;
 * the `message`/`docs`/`thresholds`/`samples` metadata is pulled from the
 * registry by reference so the two cannot drift before §15 folds it in.
 */

import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, NilErrReturnFact } from '../types.js';
import type { ImportFact } from '../../facts/imports.js';
import type { ErrorBindingsFact } from '../../facts/errors.js';
import type { ConcurrencyPrimitivesFact, ChannelOperationsFact } from '../../facts/concurrency.js';
import type { Severity } from '../../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { scopeSurfaceByFile } from '../../core/scopeSurface.js';
import { unguardedAccesses } from '../../core/guardedFields.js';
import { goroutineMapWrites } from '../../core/concurrentMapWrites.js';

const META = RULE_REGISTRY;

/** The `imports`-reading rules share one needs declaration (Go only — the TS
 *  `imports` fact serves `duplicate-import`, not these). */
const IMPORT_NEEDS = declareNeeds({
  typescript: { inapplicable: 'go-toolchain-convention' },
  go: { reads: ['imports', 'module-paths'] },
  lua: { inapplicable: 'go-toolchain-convention' },
});
type ImportNeeds = typeof IMPORT_NEEDS;

const ERROR_BINDINGS_NEEDS = declareNeeds({
  typescript: { inapplicable: 'error-return-values' },
  go: { reads: ['error-bindings', 'go-package-bindings'] },
});
type ErrorBindingsNeeds = typeof ERROR_BINDINGS_NEEDS;

const CONCURRENCY_NEEDS = declareNeeds({
  typescript: { inapplicable: 'goroutines-and-channels' },
  go: { reads: ['concurrency-primitives'] },
  lua: { inapplicable: 'goroutines-and-channels' },
});
type ConcurrencyNeeds = typeof CONCURRENCY_NEEDS;

const CHANNEL_NEEDS = declareNeeds({
  typescript: { inapplicable: 'goroutines-and-channels' },
  go: { reads: ['channel-operations'] },
  lua: { inapplicable: 'goroutines-and-channels' },
});
type ChannelNeeds = typeof CHANNEL_NEEDS;

/** A finding at column 0 — the Go binary never sets a column, so findings pin
 *  `(file, line, column=0, rule, severity)`. */
function finding(
  ruleId: string,
  severity: Severity,
  message: string,
  at: { file: string; line: number; symbol: string | undefined },
  suggestion: string,
): Finding {
  return { ruleId, severity, message, file: at.file, line: at.line, column: 0, symbol: at.symbol, suggestion };
}

const DISMISS = 'dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).';

/**
 * An import's goimports group: 0 standard library, 1 third-party, 2 local. A
 * path inside one of the project's own modules is local, whatever its shape:
 * a module path need not contain a dot (`example-backend/internal/x`), so "no
 * dot in the first element" identifies the standard library only after the
 * project's modules are ruled out — the same order goimports applies.
 *
 * @param importPath - The import path.
 * @param modulePaths - The `module` paths of the project's go.mod files.
 * @returns The group number.
 */
function importGroup(importPath: string, modulePaths: readonly string[]): number {
  if (importPath.startsWith('.')) return 2;
  if (modulePaths.some((m) => importPath === m || importPath.startsWith(m + '/'))) return 2;
  const first = importPath.includes('/') ? importPath.slice(0, importPath.indexOf('/')) : importPath;
  return first.includes('.') ? 1 : 0;
}

// ── import-organization ─────────────────────────────────────────────────────

/**
 * The first import that breaks goimports' one grouping rule: the standard
 * library comes first, in a group (blank-line-separated run) of its own. An
 * import is reported when it sits in a group that also holds the other kind,
 * or when it is a standard-library import after a non-standard one. The order
 * of third-party against local groups is a team choice (goimports imposes it
 * only under `-local`), so it is not judged.
 *
 * @param imports - One file's Go imports, in source order.
 * @param modulePaths - The project's module paths (see {@link importGroup}).
 * @returns The first offending import, or undefined.
 */
function firstUngroupedStdlibImport(imports: readonly ImportFact[], modulePaths: readonly string[]): ImportFact | undefined {
  const isStdlib = imports.map((imp) => importGroup(imp.source, modulePaths) === 0);
  // A standard-library import after a non-standard one is the import to move.
  const firstNonStdlib = isStdlib.indexOf(false);
  if (firstNonStdlib >= 0) {
    const late = isStdlib.findIndex((std, i) => std && i > firstNonStdlib);
    if (late >= 0) return imports[late];
  }
  // Otherwise the standard library leads; report a group that runs on into the
  // other kind without a blank line.
  for (let i = 1; i < imports.length; i++) {
    const sameGroup = imports[i].line === imports[i - 1].line + 1;
    if (sameGroup && isStdlib[i] !== isStdlib[i - 1]) return imports[i];
  }
  return undefined;
}

const importOrganization: RuleDefinition<ImportNeeds> = {
  id: 'import-organization',
  analyzer: 'go',
  needs: IMPORT_NEEDS,
  severity: 'high',
  message: META['import-organization'].message,
  docs: META['import-organization'].docs,
  thresholds: META['import-organization'].thresholds,
  thresholdRationale: META['import-organization'].thresholdRationale,
  samples: META['import-organization'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    // `firstImportGroupViolation` runs per file: reset the max-group scan for
    // each file and flag the first import that breaks the non-decreasing order.
    //
    // The `imports` fact is shared with the TS `duplicate-import` rule (a mixed
    // corpus concatenates both producers' output). This rule is Go-only: a Go
    // import always carries `alias` (null for an unnamed import, `.`/a name/`_`
    // otherwise), while the TS producer leaves it absent — so `alias !==
    // undefined` is the Go discriminator and TS imports are skipped here.
    const byFile = new Map<string, ImportFact[]>();
    for (const imp of ctx.facts['imports']) {
      if (imp.alias === undefined) continue; // TS import — not this rule's format
      const list = byFile.get(imp.file) ?? [];
      list.push(imp);
      byFile.set(imp.file, list);
    }
    const modulePaths = ctx.facts['module-paths'] ?? [];
    for (const [, imports] of byFile) {
      const firstViolation = firstUngroupedStdlibImport(imports, modulePaths);
      if (firstViolation) {
        out.push(finding(
          'import-organization', 'high',
          'Import block mixes standard library and third-party imports without grouping',
          { file: firstViolation.file, line: firstViolation.line, symbol: undefined },
          'Split the import block into groups separated by a blank line: standard library first, then third-party, then this module\'s own packages. `goimports -local <module path> -w <file>` does it.',
        ));
      }
    }
    return out;
  },
};

// ── import-style ────────────────────────────────────────────────────────────

const importStyle: RuleDefinition<ImportNeeds> = {
  id: 'import-style',
  analyzer: 'go',
  needs: IMPORT_NEEDS,
  severity: 'high',
  message: META['import-style'].message,
  docs: META['import-style'].docs,
  thresholds: META['import-style'].thresholds,
  thresholdRationale: META['import-style'].thresholdRationale,
  samples: META['import-style'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    for (const imp of ctx.facts['imports']) {
      // `alias === '.'` is the dot-import signal; a TS import carries no
      // `alias` (`undefined`), so it is skipped along with every non-dot Go name.
      if (imp.alias !== '.') continue;
      out.push(finding(
        'import-style', 'high',
        'Dot import detected - can lead to namespace pollution',
        { file: imp.file, line: imp.line, symbol: undefined },
        `Import the package by name (drop the \`.\`) and qualify what this file uses from it (\`pkg.Name\`). If this is an external test package that dot-imports the package it tests, keep it and ${DISMISS}`,
      ));
    }
    return out;
  },
};

// ── error-handling ──────────────────────────────────────────────────────────

/** How to clear a `_` discard whose results the code uses: check the error
 *  before the values, or write down why a failed call's values are safe. */
function discardRemedy(kept: readonly string[]): string {
  const values = kept.map((k) => `\`${k}\``).join(', ');
  return `Check the error before using ${values}: bind it (\`${[...kept, 'err'].join(', ')} := …\`) and handle or return it (wrap it with context: \`fmt.Errorf("…: %w", err)\`). ` +
    'If the value a failed call returns is the right fallback here, keep `_` and add a comment on that line saying why; a discard with such a comment is not reported.';
}

/** How to clear a call statement that drops its error: bind and handle it,
 *  or make the drop explicit with `_` and say why on that line. */
function bareDropRemedy(callee: string, results: number): string {
  const call = `${callee}(…)`;
  const bind = results === 1
    ? `\`if err := ${call}; err != nil { return fmt.Errorf("…: %w", err) }\``
    : `\`${Array(results - 1).fill('_').join(', ')}, err := ${call}\`, then \`if err != nil { return fmt.Errorf("…: %w", err) }\``;
  return `Handle or return the error: ${bind}. ` +
    `If a failure is safe to ignore here (best-effort cleanup), write \`${Array(results).fill('_').join(', ')} = ${call}\` with a comment on that line saying why; a drop with such a comment is not reported.`;
}

/** `path/filepath.Abs` → `filepath.Abs`, as the call site reads. */
function displayCallee(callee: string): string {
  const slash = callee.lastIndexOf('/');
  return slash < 0 ? callee : callee.slice(slash + 1);
}

const errorHandling: RuleDefinition<ErrorBindingsNeeds> = {
  id: 'error-handling',
  analyzer: 'go',
  needs: ERROR_BINDINGS_NEEDS,
  severity: 'severe',
  message: META['error-handling'].message,
  docs: META['error-handling'].docs,
  thresholds: META['error-handling'].thresholds,
  thresholdRationale: META['error-handling'].thresholdRationale,
  samples: META['error-handling'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    const surfaceByFile = scopeSurfaceByFile(ctx.facts['go-package-bindings']);
    for (const fn of ctx.facts['error-bindings']) {
      for (const d of fn.discards ?? []) {
        if (d.neverFails) continue;
        if (d.bare) {
          // Silent: no `_` records a decision, so a failure passes unseen.
          const results = d.local ? surfaceByFile.get(fn.file)?.errorResults.get(d.callee) ?? null : d.knownErrorResults;
          if (results === null) continue;
          const name = d.shown ?? displayCallee(d.callee);
          out.push(finding(
            'error-handling', 'severe',
            `\`${name}\` returns an error that this call statement drops without a word, so a failure goes unnoticed`,
            { file: fn.file, line: d.line, symbol: fn.name },
            bareDropRemedy(name, results),
          ));
          continue;
        }
        // A call whose every result is dropped (`_ = os.RemoveAll(dir)`,
        // `_, _ = fmt.Fprintf(w, …)`) is made for its effect: the explicit `_`
        // is the author's best-effort decision, as errcheck and gosec G104
        // read it. Only a discard whose values the code goes on to use carries
        // a failure forward unseen.
        const kept = d.kept ?? [];
        if (kept.length === 0) continue;
        const count = d.local ? surfaceByFile.get(fn.file)?.errorResults.get(d.callee) ?? null : d.knownErrorResults;
        if (count !== d.results) continue;
        out.push({
          ...finding(
            'error-handling', 'severe',
            `The error returned by \`${d.shown ?? displayCallee(d.callee)}\` is discarded with \`_\` while ${kept.length === 1 ? 'its result' : 'its results'} ${kept.map((k) => `\`${k}\``).join(', ')} ${kept.length === 1 ? 'is' : 'are'} used, so a failed call goes on with whatever it returned`,
            { file: fn.file, line: d.line, symbol: fn.name },
            discardRemedy(kept),
          ),
        });
      }
      // A value is dropped when nothing reads `err` between its binding and the
      // overwrite that ends it (or the end of the function).
      const drops = fn.assigns.some((a) => !fn.uses.some((u) => u > a.at && (a.killedAt === null || u < a.killedAt)));
      if (drops) {
        out.push(finding(
          'error-handling', 'severe',
          'Function assigns an error that is never checked, returned, or propagated',
          { file: fn.file, line: fn.line, symbol: fn.name },
          'Check the error where it is assigned (`if err != nil { return fmt.Errorf("…: %w", err) }`), or, if it is safe to ignore, assign it to `_` with a comment saying why.',
        ));
      }
    }
    return out;
  },
};

// ── concurrency ─────────────────────────────────────────────────────────────

const concurrency: RuleDefinition<ConcurrencyNeeds> = {
  id: 'concurrency',
  analyzer: 'go',
  needs: CONCURRENCY_NEEDS,
  severity: 'severe',
  message: META['concurrency'].message,
  docs: META['concurrency'].docs,
  thresholds: META['concurrency'].thresholds,
  thresholdRationale: META['concurrency'].thresholdRationale,
  samples: META['concurrency'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    // A goroutine is a race when it writes a variable it captured with
    // nothing ordering the writes; a fire-and-forget launch is not one.
    for (const fn of ctx.facts['concurrency-primitives']) {
      for (const race of fn.races ?? []) {
        out.push(finding(
          'concurrency', 'severe',
          `Goroutine writes captured variable "${race.name}" without a lock, atomic, or wait ordering the writes`,
          { file: fn.file, line: race.line, symbol: fn.name },
          `Guard the writes to "${race.name}" with a sync.Mutex or sync/atomic, or give each goroutine its own value and combine the results after wg.Wait() or over a channel. If the goroutines are ordered by something this audit cannot see, ${DISMISS}`,
        ));
      }
    }
    // A field most of its type's methods touch only under a receiver mutex,
    // touched here without it (see src/core/guardedFields.ts).
    for (const u of unguardedAccesses(ctx.facts['concurrency-primitives'])) {
      out.push(finding(
        'concurrency', 'severe',
        `Method "${u.method.name}" touches ${u.receiver}.${u.field} without holding ${u.receiver}.${u.lock}, which guards it in ${u.held} of the ${u.total} methods that touch it`,
        { file: u.method.file, line: u.method.line, symbol: u.method.name },
        `Hold ${u.receiver}.${u.lock} around the access (\`${u.receiver}.${u.lock}.Lock(); defer ${u.receiver}.${u.lock}.Unlock()\`), as the other methods do. If every caller already holds the lock, say so in the method's doc comment and ${DISMISS}`,
      ));
    }
    // A map field a goroutine writes with no lock held while other code of the
    // type writes it too (see src/core/concurrentMapWrites.ts).
    for (const w of goroutineMapWrites(ctx.facts['concurrency-primitives'])) {
      out.push(finding(
        'concurrency', 'severe',
        `Goroutine started in "${w.method.name}" writes map ${w.receiver}.${w.field} (in ${w.receiver}.${w.via}) with no lock held, while "${w.otherWriter}" also writes it; concurrent map writes abort the process`,
        { file: w.method.file, line: w.goLine, symbol: w.method.name },
        `Hold the lock that guards ${w.receiver}.${w.field} while the goroutine writes it, or make the field a sync.Map.`,
      ));
    }
    return out;
  },
};

// ── channel-deadlock ────────────────────────────────────────────────────────

const channelDeadlock: RuleDefinition<ChannelNeeds> = {
  id: 'channel-deadlock',
  analyzer: 'go',
  needs: CHANNEL_NEEDS,
  severity: 'critical',
  message: META['channel-deadlock'].message,
  docs: META['channel-deadlock'].docs,
  thresholds: META['channel-deadlock'].thresholds,
  thresholdRationale: META['channel-deadlock'].thresholdRationale,
  samples: META['channel-deadlock'].samples,
  analyze(ctx): Finding[] {
    const out: Finding[] = [];
    for (const fn of ctx.facts['channel-operations']) {
      // A `go` statement makes the deadlock unprovable (the counterpart could
      // live in the spawned goroutine), so the function is cleared.
      if (fn.hasGo) continue;
      for (const name of fn.unbuffered) {
        if ((fn.ops[name] ?? 0) >= 2) {
          out.push(finding(
            'channel-deadlock', 'critical',
            'Guaranteed deadlock: unbuffered channel is both sent to and received from in the same goroutine',
            { file: fn.file, line: fn.line, symbol: fn.name },
            'Make the channel buffered (`make(chan T, 1)`), or move the send or the receive into its own goroutine.',
          ));
          break;
        }
      }
    }
    return out;
  },
};

const NIL_ERR_NEEDS = declareNeeds({
  typescript: { inapplicable: 'error-return-values' },
  go: { reads: ['nil-error-returns'] },
});

/**
 * One finding per `return` that replaces a checked error with nil (nilerr).
 * @param facts - The nil-error-return facts of every Go file.
 * @returns The findings.
 */
export function detectNilErrReturns(facts: readonly NilErrReturnFact[]): Finding[] {
  return facts.map((r) => ({
    ruleId: 'nil-error-return',
    severity: 'high',
    message: `Error dropped: this \`if ${r.err} != nil\` block returns nil for the error without using \`${r.err}\`, so the caller sees success (nilerr).`,
    file: r.file,
    line: r.line,
    column: r.column,
    symbol: `${r.fn}:${r.err}`,
    suggestion: `Return \`${r.err}\` (wrapped with context: \`fmt.Errorf("…: %w", ${r.err})\`) instead of nil, or, if this failure is expected and safe to ignore, say so in a comment and return a value the caller can tell apart from success.`,
  }));
}

/** nil-error-return — edit-scoped: judges the `return nil` lines an edit adds. */
const nilErrorReturn: RuleDefinition<typeof NIL_ERR_NEEDS> = {
  id: 'nil-error-return',
  judgesEdits: true,
  analyzer: 'go',
  needs: NIL_ERR_NEEDS,
  severity: 'high',
  message: META['nil-error-return'].message,
  docs: META['nil-error-return'].docs,
  thresholds: META['nil-error-return'].thresholds,
  samples: META['nil-error-return'].samples,
  analyze(ctx): Finding[] {
    return detectNilErrReturns(ctx.facts['nil-error-returns']);
  },
};

/** The Go-specific rules, in registry order. */
export const goRules = [
  importOrganization,
  importStyle,
  errorHandling,
  concurrency,
  channelDeadlock,
  nilErrorReturn,
];
