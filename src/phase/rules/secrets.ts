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
import { idiomFor } from '../idioms.js';
import type { RuleDefinition, Finding, CandidateSite } from '../types.js';
import type { SecretCandidate } from '../../facts/security.js';
import type { StringLiteralFact } from '../../facts/literals.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { classifySecret, credentialFormat, isCredentialName, isCredentialSelector, isDocumentedExample, type SecretEvidence } from '../../analyzers/secretEvidence.js';
import { isEnvFileName } from '../../utils/globLists.js';

const META = RULE_REGISTRY['hardcoded-secret'];

const SECRET_NEEDS = declareNeeds({
  typescript: { reads: ['secret-candidates', 'string-literals'] },
  go: { reads: ['secret-candidates', 'string-literals'] },
  lua: { unsupported: true },
  // Committed dotenv files (`.env.test`): each `KEY=value` line is an assignment candidate.
  nonCode: { formats: ['env'], reads: ['secret-candidates'] },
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
  selector?: string,
): Finding {
  const label = name ? ` "${name}"` : '';
  // A selector names the field (`#password`, `input[name=api_token]`): its last word names the variable.
  const variable = environmentName(name ?? selector?.match(/[A-Za-z][\w-]*(?=[^A-Za-z]*$)/)?.[0]);
  const reference = idiomFor(site.file, 'envRead')(variable);
  // Say why this is judged a credential, so a reader can tell whether the judgement is wrong.
  const why = evidence.kind === 'credential-format'
    ? `it matches the ${evidence.format} format (${value.length} characters)`
    : selector !== undefined
      ? `it is passed directly after the credential selector "${selector}" (${value.length} characters)`
      : `it is assigned to${label}, a credential name, and is not a placeholder (${value.length} characters)`;
  const ifWrong = evidence.kind === 'credential-format'
    ? 'Treat it as exposed: revoke it at the provider even after removing it.'
    : selector !== undefined
      ? 'If it is test input, read it from a fixture or an environment variable all the same.'
      : 'If it is not a credential, rename the binding so its name does not say it holds one.';
  const base = site.file.slice(site.file.lastIndexOf('/') + 1);
  // A committed env file already is the environment: the fix is to stop committing it, not to read it from env.
  const envFile = isEnvFileName(base);
  const message = envFile
    ? `Hardcoded secret${label}: ${base} is committed and sets ${name ?? 'a credential'} to a value that is not a placeholder (${value.length} characters). ` +
      'Anyone who can read the repository can read it, and it stays in git history. ' +
      `Stop tracking ${base} (git rm --cached, then add it to .gitignore), commit a ${base.startsWith('.env') ? '.env.example' : 'example file'} with a placeholder instead, ` +
      'and rotate the credential, since removing it does not take it out of history. ' +
      'If the value is a deliberate non-secret test value, replace it with an obvious placeholder so it does not read as a credential.'
    : `Hardcoded secret${label}: ${why}. Anyone who can read the repository can read it, and it stays in git history. ` +
      `Read it from ${reference} or a secret store instead, and rotate it if it was ever real. ${ifWrong}`;
  return {
    ruleId: 'hardcoded-secret',
    severity: 'critical',
    message,
    file: site.file,
    line: site.line,
    column: site.column,
    resolution: {
      action: 'remove-hardcoded-secret',
      summary: envFile
        ? `Stop tracking ${base} (\`git rm --cached ${base}\`, then add it to .gitignore), commit ${base.startsWith('.env') ? 'a .env.example' : 'an example file'} with a placeholder in its place, and rotate ${name ?? 'the credential'}: removing the file does not take the value out of git history.`
        : `Replace the hardcoded${label} credential with a reference to an environment variable or secret store (e.g. ${reference}).`,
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
  const report = (site: { file: string; line: number; column: number; endLine?: number }, name: string | undefined, value: string, evidence: SecretEvidence, selector?: string): void => {
    if (reportedWithin(site.file, value, site.line)) return;
    const key = `${site.file}\0${value}`;
    reported.set(key, [...(reported.get(key) ?? []), [site.line, site.endLine ?? site.line] as const]);
    findings.push(makeFinding(site, name, value, evidence, selector));
  };
  const emit = (c: { file: string; line: number; column: number }, disposition: string): void => {
    emitCandidate?.({ ruleId: 'hardcoded-secret', file: c.file, span: { line: c.line, column: c.column }, disposition });
  };

  // Named sites first, so a format match there is reported with its name.
  for (const c of candidates) {
    let secret = false;
    if (c.position === 'call') {
      // `fill('#password', v)`, `set('Authorization', v)`, `setItem('token', v)`:
      // a selector names the argument directly after it, and only that one. A
      // credential word elsewhere in a call (`sample(id, name, 'Authorization')`)
      // says nothing about the call's other strings.
      const position = (i: number): number => c.argIndex?.[i] ?? i;
      const selectorAt = new Map(c.args.flatMap((v, i) => (isCredentialSelector(v) ? [[position(i), v] as const] : [])));
      c.args.forEach((value, i) => {
        if (isCredentialSelector(value)) return;
        const selector = selectorAt.get(position(i) - 1);
        const evidence = classifySecret(value, selector !== undefined);
        if (evidence) { report(c, undefined, value, evidence, selector); secret = true; }
      });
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
    if (format && !isDocumentedExample(value)) report(lit, undefined, value, { kind: 'credential-format', format });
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
