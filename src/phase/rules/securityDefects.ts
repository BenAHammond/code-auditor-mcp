/**
 * Spec 68 §3.2 — the three single-file security rules (Spec 61 R6), migrated to
 * `analyze(ctx)`. They read the `security-candidates` fact, whose producer
 * (`securityCandidates.ts`) already resolved the structural half the legacy
 * `UniversalSecurityAnalyzer` walked the AST to obtain:
 *
 *   - `command-injection-risk`       — a shell/process invocation whose command
 *     is interpolated/concatenated (the producer resolved `unsafe`).
 *   - `dynamic-require-of-project-path` — a computed require/import specifier
 *     (the producer filtered out literals and carried the raw arg + callee text).
 *   - `unescaped-html-interpolation` — a sink-reaching template substitution that
 *     resolves to a member access (the producer ran the three-phase sink flow).
 *
 * The rule's job is the pure-text classification the producer could not do
 * without deciding — `isConfigPath` (dynamic-require) — and the
 * finding/message/resolution construction. There is no test/fixture skip: the
 * legacy per-file early return is gone, and which files are tests is decided by
 * `excludePaths` alone. The producers never decided "is this
 * a finding"; they projected the positional context and the resolved
 * name/prop, exactly as `secretCandidates.ts` does for `secret-candidates`.
 *
 * The helper function (`isConfigPath`) is re-homed
 * verbatim — copied, not imported, because `UniversalSecurityAnalyzer` is
 * deleted in §15 and the rule must not couple the new pipeline to a class about
 * to disappear. The finding messages are the full legacy literals (not the
 * registry's shortened `{method}`/`{path}`/`{field}` templates), matching how
 * `hardcoded-connection` and `hardcoded-secret` carry their pre-migration text.
 */

import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, SecurityCandidate } from '../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { goPackageSurfaceByDir, settledBySiblingConstants } from '../goPackageBindings.js';

const META_INJ = RULE_REGISTRY['command-injection-risk'];
const META_REQ = RULE_REGISTRY['dynamic-require-of-project-path'];
const META_HTML = RULE_REGISTRY['unescaped-html-interpolation'];

/** Command injection and unescaped HTML read `security-candidates` in both
 *  languages (Go: exec.Command via a shell, template.HTML of a value). */
const SECURITY_DEFECT_NEEDS = declareNeeds({
  typescript: { reads: ['security-candidates'] },
  go: { reads: ['security-candidates'] },
  lua: { unsupported: true },
});
/** Command injection also reads Go's package surface: a program name a
 *  sibling file proves value-free settles there. */
const COMMAND_INJECTION_NEEDS = declareNeeds({
  typescript: { reads: ['security-candidates'] },
  go: { reads: ['security-candidates', 'go-package-bindings'] },
  lua: { unsupported: true },
});
/** require()/import() of a computed path is ECMAScript module syntax. */
const DYNAMIC_REQUIRE_NEEDS = declareNeeds({
  typescript: { reads: ['security-candidates'] },
  go: { inapplicable: 'es-module-syntax' },
  lua: { inapplicable: 'es-module-syntax' },
});
type SecurityDefectNeeds = typeof SECURITY_DEFECT_NEEDS | typeof DYNAMIC_REQUIRE_NEEDS;

/** Remedies name the language's own safe form. */
const isGoFile = (file: string): boolean => file.endsWith('.go');

// ── Classification (re-homed verbatim from UniversalSecurityAnalyzer) ───────

/** Is this specifier a project-config-path-derived one (the config candidate /
 *  project-root join / directory-walk result this rule exists to catch)? */
function isConfigPath(text: string): boolean {
  const lower = text.toLowerCase();
  return /config/.test(lower) && /path|file|dir|join\(|resolve\(|pathtofileurl|href/.test(lower);
}

// ── Detection ───────────────────────────────────────────────────────────────

/** The member of the `SecurityCandidate` union whose `kind` is `K`. */
type CandidateOf<K extends SecurityCandidate['kind']> = Extract<SecurityCandidate, { kind: K }>;

/** The per-rule specifics the shared emitter fills into the common scaffold. */
interface SecurityDefectSpec<K extends SecurityCandidate['kind']> {
  kind: K;
  /** Extra candidate filter past the kind match. */
  accept?: (c: CandidateOf<K>) => boolean;
  ruleId: string;
  severity: Finding['severity'];
  symbol: (c: CandidateOf<K>) => string;
  message: (c: CandidateOf<K>) => string;
  resolutionAction: string;
  resolutionSummary: (c: CandidateOf<K>) => string;
  resolutionSymbols: (c: CandidateOf<K>) => string[];
}

/** Emit one finding per candidate matching `spec`. The three single-file rules
 *  repeat the same loop + finding/resolution scaffold; only
 *  the classification (kind/accept) and the text (message/summary/symbol) vary. */
function detectSecurityDefect<K extends SecurityCandidate['kind']>(
  candidates: readonly SecurityCandidate[],
  spec: SecurityDefectSpec<K>,
): Finding[] {
  const findings: Finding[] = [];
  for (const c of candidates) {
    if (c.kind !== spec.kind) continue;
    const candidate = c as CandidateOf<K>;
    if (spec.accept && !spec.accept(candidate)) continue;
    findings.push({
      ruleId: spec.ruleId,
      severity: spec.severity,
      message: spec.message(candidate),
      file: candidate.file,
      line: candidate.line,
      column: candidate.column,
      symbol: spec.symbol(candidate),
      resolution: {
        action: spec.resolutionAction,
        summary: spec.resolutionSummary(candidate),
        symbols: spec.resolutionSymbols(candidate),
        files: [candidate.file],
        lines: [candidate.line],
      },
    });
  }
  return findings;
}

/** Re-homes `checkCommandInjection`: emit a finding per unsafe shell call. */
const COMMAND_INJECTION: SecurityDefectSpec<'command-injection'> = {
  kind: 'command-injection',
  ruleId: 'command-injection-risk',
  severity: 'critical',
  symbol: (c) => c.fnName,
  message: (c) => isGoFile(c.file)
    ? `Unsafe process invocation: ${c.fnName}() runs a program or shell script built from a value, so the value can become a shell command. ` +
      'Run the program directly with a literal name and pass each argument separately; never hand a shell (sh -c) a built string.'
    : `Unsafe process invocation: ${c.fnName}() is passed a command built by interpolation/concatenation, so a value can become a shell command. ` +
      'Pass the command as a string literal and arguments as an argv array (execFileSync/spawn), never a shell string.',
  resolutionAction: 'use-argv-array',
  resolutionSummary: (c) =>
    `Replace ${c.fnName} with an argv-array form (execFileSync/spawn) whose command is a string literal ` +
    'and whose arguments are separate array elements, so no shell interprets them.',
  resolutionSymbols: (c) => [c.fnName],
};

/** Re-homes `checkDynamicRequire`: emit a finding per computed config-path require. */
const DYNAMIC_REQUIRE: SecurityDefectSpec<'dynamic-require'> = {
  kind: 'dynamic-require',
  accept: (c) => isConfigPath(c.argText),
  ruleId: 'dynamic-require-of-project-path',
  severity: 'critical',
  // §7 — the computed specifier is what located this finding; two dynamic
  // requires in one file must not collapse to one fingerprint.
  symbol: (c) => c.argText,
  message: (c) =>
    `Dynamic require/import of a project config path: ${c.argText}. A path discovered from the project tree is executed ` +
    "when it is require()'d or import()'d. Read config files without executing them (static extraction).",
  resolutionAction: 'static-config-extraction',
  resolutionSummary: () =>
    'Replace the dynamic require/import with static extraction (read the source and extract the literal export) ' +
    'so a project-supplied config is never executed.',
  resolutionSymbols: (c) => [c.calleeText],
};

/** Re-homes `checkUnescapedHtml` + `checkInterpolation`: emit a finding per
 *  sink-reaching unescaped member-access interpolation. */
const UNESCAPED_HTML: SecurityDefectSpec<'unescaped-html'> = {
  kind: 'unescaped-html',
  ruleId: 'unescaped-html-interpolation',
  severity: 'severe',
  symbol: (c) => c.prop,
  message: (c) => isGoFile(c.file)
    ? `Unescaped HTML interpolation: ${c.prop} is converted to a trusted html/template type, so the template will not escape it. ` +
      'Pass the plain string and let html/template escape it; convert only constant, known-safe markup.'
    : `Unescaped HTML interpolation: ${c.prop} is inserted into an HTML template without an escaping call. ` +
      'Analysis-controlled strings (file paths, messages, previews) can carry markup — wrap the interpolation in escapeHtml() to prevent stored XSS.',
  resolutionAction: 'escape-html-interpolation',
  resolutionSummary: (c) =>
    `Wrap the ${c.prop} interpolation in an escaping call (e.g. \${escapeHtml(${c.prop})}) before it reaches the HTML template.`,
  resolutionSymbols: (c) => [c.prop],
};

const commandInjectionRisk: RuleDefinition<typeof COMMAND_INJECTION_NEEDS> = {
  id: 'command-injection-risk',
  analyzer: 'security',
  needs: COMMAND_INJECTION_NEEDS,
  severity: 'critical',
  message: META_INJ.message,
  docs: META_INJ.docs,
  thresholds: META_INJ.thresholds,
  samples: META_INJ.samples,
  analyze(ctx): Finding[] {
    const surfaceByDir = goPackageSurfaceByDir(ctx.facts['go-package-bindings']);
    const unsettled = ctx.facts['security-candidates'].filter((c) =>
      c.kind !== 'command-injection' || !settledBySiblingConstants(c.file, c.siblingConstants ?? [], surfaceByDir));
    return detectSecurityDefect(unsettled, COMMAND_INJECTION);
  },
};

const dynamicRequireOfProjectPath: RuleDefinition<typeof DYNAMIC_REQUIRE_NEEDS> = {
  id: 'dynamic-require-of-project-path',
  analyzer: 'security',
  needs: DYNAMIC_REQUIRE_NEEDS,
  severity: 'critical',
  message: META_REQ.message,
  docs: META_REQ.docs,
  thresholds: META_REQ.thresholds,
  samples: META_REQ.samples,
  analyze(ctx): Finding[] {
    return detectSecurityDefect(ctx.facts['security-candidates'], DYNAMIC_REQUIRE);
  },
};

const unescapedHtmlInterpolation: RuleDefinition<typeof SECURITY_DEFECT_NEEDS> = {
  id: 'unescaped-html-interpolation',
  analyzer: 'security',
  needs: SECURITY_DEFECT_NEEDS,
  severity: 'severe',
  message: META_HTML.message,
  docs: META_HTML.docs,
  thresholds: META_HTML.thresholds,
  samples: META_HTML.samples,
  analyze(ctx): Finding[] {
    return detectSecurityDefect(ctx.facts['security-candidates'], UNESCAPED_HTML);
  },
};

/** Command injection, which also reads Go's package surface. */
export const commandInjectionRules: readonly RuleDefinition<typeof COMMAND_INJECTION_NEEDS>[] = [
  commandInjectionRisk,
];

/** The other two single-file security rules, in registry order. */
export const securityDefectRules: readonly RuleDefinition<SecurityDefectNeeds>[] = [
  dynamicRequireOfProjectPath,
  unescapedHtmlInterpolation,
];
