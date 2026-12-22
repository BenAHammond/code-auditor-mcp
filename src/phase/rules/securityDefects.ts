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
import { idiomFor } from '../idioms.js';
import type { RuleDefinition, Finding } from '../types.js';
import type { CommandInjectionSite, SecurityCandidate } from '../../facts/security.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { scopeSurfaceByFile, settledBySiblingConstants, untracedParameter } from '../../core/scopeSurface.js';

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
/** Unescaped HTML also reads the TypeScript call graph: a sink in one file can
 *  call an exported function whose template lives in another. */
const UNESCAPED_HTML_NEEDS = declareNeeds({
  typescript: { reads: ['security-candidates', 'cross-file-html'] },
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

/**
 * Re-homes `checkCommandInjection`: emit a finding per unsafe process call,
 * worded by the file's language from the site (what runs, and where tracing
 * its value stopped).
 *
 * @param untracedOf - Where a candidate's value stopped being traceable, if known.
 * @returns The defect spec.
 */
function commandInjectionSpec(
  untracedOf: (c: CandidateOf<'command-injection'>) => CommandInjectionSite['untraced'] | undefined,
): SecurityDefectSpec<'command-injection'> {
  const site = (c: CandidateOf<'command-injection'>): CommandInjectionSite => {
    const untraced = untracedOf(c);
    return { fnName: c.fnName, shell: c.shell, value: c.value, ...(untraced ? { untraced } : {}) };
  };
  return {
    kind: 'command-injection',
    ruleId: 'command-injection-risk',
    severity: 'critical',
    symbol: (c) => c.fnName,
    message: (c) => idiomFor(c.file, 'commandInjection')(site(c)),
    resolutionAction: 'use-argv-array',
    resolutionSummary: (c) => idiomFor(c.file, 'commandInjectionFix')(site(c)),
    resolutionSymbols: (c) => [c.fnName],
  };
}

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
  message: (c) => idiomFor(c.file, 'unescapedHtml')(c),
  resolutionAction: 'escape-html-interpolation',
  resolutionSummary: (c) =>
    c.decoded
      ? `Escape the decoded ${c.prop} again (escapeHtml(node.${c.prop})) before it reaches the HTML sink.`
      : `Wrap the ${c.prop} interpolation in an escaping call (e.g. \${escapeHtml(${c.prop})}) before it reaches the HTML template.`,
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
    const bindings = ctx.facts['go-package-bindings'];
    const surfaceByFile = scopeSurfaceByFile(bindings);
    const unsettled = ctx.facts['security-candidates'].filter((c) =>
      c.kind !== 'command-injection' || !settledBySiblingConstants(c.file, c.siblingConstants ?? [], surfaceByFile));
    const untracedOf = (c: CandidateOf<'command-injection'>) =>
      (c.siblingConstants?.length ? untracedParameter(c.file, c.siblingConstants, surfaceByFile, bindings) : null) ?? undefined;
    return detectSecurityDefect(unsettled, commandInjectionSpec(untracedOf));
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

const unescapedHtmlInterpolation: RuleDefinition<typeof UNESCAPED_HTML_NEEDS> = {
  id: 'unescaped-html-interpolation',
  analyzer: 'security',
  needs: UNESCAPED_HTML_NEEDS,
  severity: 'severe',
  message: META_HTML.message,
  docs: META_HTML.docs,
  thresholds: META_HTML.thresholds,
  samples: META_HTML.samples,
  analyze(ctx): Finding[] {
    const local = ctx.facts['security-candidates'];
    const seen = new Set(local.filter((c) => c.kind === 'unescaped-html').map((c) => `${c.file}:${c.line}:${c.column}`));
    const joined = (ctx.facts['cross-file-html'] ?? []).filter((c) => !seen.has(`${c.file}:${c.line}:${c.column}`));
    return detectSecurityDefect([...local, ...joined], UNESCAPED_HTML);
  },
};

/** Command injection, which also reads Go's package surface. */
export const commandInjectionRules: readonly RuleDefinition<typeof COMMAND_INJECTION_NEEDS>[] = [
  commandInjectionRisk,
];

/** Dynamic require/import of a project path. */
export const securityDefectRules: readonly RuleDefinition<SecurityDefectNeeds>[] = [
  dynamicRequireOfProjectPath,
];

/** Unescaped HTML, which also reads the cross-file joins (registry order: after the above). */
export const unescapedHtmlRules: readonly RuleDefinition<typeof UNESCAPED_HTML_NEEDS>[] = [
  unescapedHtmlInterpolation,
];
