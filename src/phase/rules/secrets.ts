/**
 * `hardcoded-secret` — a credential embedded in source.
 *
 * The value decides, through the shared classifier in
 * `analyzers/secretEvidence.ts`:
 *
 * - **Any string literal** in a documented credential format (provider token,
 *   JWT, PEM private key) is a secret wherever it appears and whatever it is
 *   named — read from the `string-literals` fact, so a key passed straight into
 *   a call (`stripe.New("sk_live_…")`) is found too.
 * - **A credential-context literal** — bound to a credential-ish name
 *   (`dbPassword`, `WEBHOOK_SECRET`) or passed beside a credential selector
 *   (`page.type("#password", …)`) — is a secret when its value carries evidence
 *   (a digit or a hard symbol). Read from `secret-candidates`, which carries the
 *   binding name, key or call arguments.
 *
 * A site found both ways is reported once. Test files are excluded by
 * `excludePaths` configuration alone.
 */

import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, SecretCandidate, CandidateSite, StringLiteralFact } from '../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { classifySecret, credentialFormat, isCredentialName, isCredentialSelector, type SecretEvidence } from '../../analyzers/secretEvidence.js';

const META = RULE_REGISTRY['hardcoded-secret'];

const SECRET_NEEDS = declareNeeds({
  typescript: { reads: ['secret-candidates', 'string-literals'] },
  go: { reads: ['secret-candidates', 'string-literals'] },
  lua: { unsupported: true },
});
type SecretNeeds = typeof SECRET_NEEDS;

/** A literal's source text without its quotes (`'…'`, `"…"`, `` `…` ``). */
function unquote(text: string): string {
  const t = text.trim();
  return t.length >= 2 && /^['"`]$/.test(t[0]) && t[t.length - 1] === t[0] ? t.slice(1, -1) : t;
}

function environmentName(name: string | undefined): string {
  const n = name ? name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toUpperCase() : '';
  return n || 'SECRET';
}

function makeFinding(
  site: { file: string; line: number; column: number },
  name: string | undefined,
  value: string,
  evidence: SecretEvidence,
): Finding {
  const label = name ? ` "${name}"` : '';
  const what = evidence.kind === 'credential-format'
    ? `a ${evidence.format} (${value.length} characters)`
    : `a ${value.length}-character credential`;
  const variable = environmentName(name);
  const reference = site.file.endsWith('.go') ? `os.Getenv("${variable}")` : `process.env.${variable}`;
  return {
    ruleId: 'hardcoded-secret',
    severity: 'critical',
    message:
      `Hardcoded secret${label} detected: ${what} is embedded in source. ` +
      'Move it to an environment variable or secret store.',
    file: site.file,
    line: site.line,
    column: site.column,
    resolution: {
      action: 'remove-hardcoded-secret',
      summary:
        `Replace the hardcoded${label} credential with a reference to an environment variable or secret store (e.g. ${reference}).`,
      symbols: name ? [name] : undefined,
      files: [site.file],
      lines: [site.line],
    },
  };
}

function detectHardcodedSecret(
  candidates: readonly SecretCandidate[],
  literals: readonly StringLiteralFact[],
  emitCandidate?: (candidate: CandidateSite) => void,
): Finding[] {
  const findings: Finding[] = [];
  /** The line span of every site that reported each `file + value`, so a value
   *  found both ways — as a named site and as a literal inside it, possibly on
   *  a later line (`const KEY =\n  "sk_live_…"`) — is reported once. */
  const reported = new Map<string, Array<readonly [number, number]>>();
  const reportedWithin = (file: string, value: string, line: number): boolean =>
    (reported.get(`${file}\0${value}`) ?? []).some(([from, to]) => line >= from && line <= to);
  const report = (site: { file: string; line: number; column: number; endLine?: number }, name: string | undefined, value: string, evidence: SecretEvidence): void => {
    if (reportedWithin(site.file, value, site.line)) return;
    const key = `${site.file}\0${value}`;
    reported.set(key, [...(reported.get(key) ?? []), [site.line, site.endLine ?? site.line] as const]);
    findings.push(makeFinding(site, name, value, evidence));
  };
  const emit = (c: { file: string; line: number; column: number }, disposition: string): void => {
    emitCandidate?.({ ruleId: 'hardcoded-secret', file: c.file, span: { line: c.line, column: c.column }, disposition });
  };

  // Named sites first, so a format match there is reported with its name.
  for (const c of candidates) {
    let secret = false;
    if (c.position === 'call') {
      const besideSelector = c.args.some(isCredentialSelector);
      for (const value of c.args) {
        if (isCredentialSelector(value)) continue;
        const evidence = classifySecret(value, besideSelector);
        if (evidence) { report(c, undefined, value, evidence); secret = true; }
      }
    } else if (c.published && !credentialFormat(c.value)) {
      // Served as a response body and nothing else: public data. A documented
      // credential format is still reported below, served or not.
      emit(c, 'published');
      continue;
    } else {
      const evidence = classifySecret(c.value, isCredentialName(c.name));
      if (evidence) { report(c, c.name, c.value, evidence); secret = true; }
    }
    emit(c, secret ? 'secret' : 'clean');
  }

  // Every other literal: a documented credential format is a secret anywhere.
  for (const lit of literals) {
    const value = unquote(lit.value);
    const format = credentialFormat(value);
    if (format) report(lit, undefined, value, { kind: 'credential-format', format });
  }
  return findings;
}

const hardcodedSecret: RuleDefinition<SecretNeeds> = {
  id: 'hardcoded-secret',
  analyzer: 'secrets',
  needs: SECRET_NEEDS,
  severity: 'critical',
  message: META.message,
  docs: META.docs,
  thresholds: META.thresholds,
  samples: META.samples,
  dispositions: [
    { key: 'clean', description: 'Not a hardcoded credential: no documented credential format, and no credential context with value evidence.' },
    { key: 'published', description: 'Not judged by its name: a top-level, unexported binding whose every use writes it as an HTTP response body, so the value is served publicly. A documented credential format is still reported.' },
    { key: 'secret', description: 'A hardcoded credential: a documented credential format (provider token, JWT, private key) anywhere, or a credential-named binding or selector-adjacent argument whose value carries a digit or a hard symbol.' },
  ],
  analyze(ctx): Finding[] {
    return detectHardcodedSecret(ctx.facts['secret-candidates'], ctx.facts['string-literals'], ctx.emitCandidate);
  },
};

/** The hardcoded-secret rule, in registry order. */
export const secretsRules: readonly RuleDefinition<SecretNeeds>[] = [
  hardcodedSecret,
];
