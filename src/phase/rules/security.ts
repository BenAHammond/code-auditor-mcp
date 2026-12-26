/**
 * Spec 68 §3.2 — the hardcoded-credential rules, migrated to `analyze(ctx)`.
 *
 * `hardcoded-connection` re-homes `UniversalDataAccessAnalyzer.checkGeneralPatterns`
 * (the one detector that walks raw string literals): flag any string whose text
 * matches a connection-string shape. It reads the `string-literals` fact, whose
 * producer already pre-computed the `enclosingFunction` label the legacy
 * `enclosingIdentity` returned, so the symbol (`<fn>:hardcoded-connection[:n]`)
 * is byte-identical to the pre-migration output. The message is the full legacy
 * literal, not the registry's shortened template.
 *
 * `hardcoded-secret` (UniversalSecretsAnalyzer) lives in `secrets.ts`: it
 * anchors at the enclosing `variable_declarator` / `assignment_expression` /
 * `pair` / `call_expression`, not at the string node, so it reads the
 * `secret-candidates` fact carrying that positional context.
 *
 * The other three security rules (`command-injection-risk`,
 * `dynamic-require-of-project-path`, `unescaped-html-interpolation`) read
 * call-site / expression context, another later fact kind.
 */

import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding } from '../types.js';
import type { StringLiteralFact } from '../../facts/literals.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';

const META = RULE_REGISTRY['hardcoded-connection'];

/** The shared declaration for the hardcoded-credential rules in this slice. */
const SECURITY_NEEDS = declareNeeds({
  typescript: { reads: ['string-literals'] },
  go: { reads: ['string-literals'] },
});
type SecurityNeeds = typeof SECURITY_NEEDS;

/**
 * A database URL with an authority — `postgres://user:pw@host/db`,
 * `mongodb+srv://cluster0.example.net` — in any of the schemes' standard
 * spellings. A bare scheme (`"postgres://"`, used to rewrite a configured
 * URL's prefix) names no host and holds no credential, so it is not one;
 * neither does an elided one (`"postgresql://..."` in help text): a host or a
 * credential has at least one letter or digit.
 */
const DATABASE_URL = /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql):\/\/[^\s"'`/]*[A-Za-z0-9][^\s"'`/]*/i;

/**
 * ADO.NET-style connection strings, which name their server and database. As
 * for a URL, an elided one (`Server=…;Database=` in prose) names neither: each
 * value has at least one letter or digit.
 */
const KEYED_CONNECTION = [
  /Server=[^;]*[A-Za-z0-9][^;]*;\s*Database=[^;\s]*[A-Za-z0-9]/i,
  /Data Source=[^;]*[A-Za-z0-9][^;]*;\s*Initial Catalog=[^;\s]*[A-Za-z0-9]/i,
];

/** The quote characters that open a string in the languages this rule reads. */
const QUOTES = new Set(['"', "'", '`']);

/** A keyed connection string's password entry with a value. */
const KEYED_PASSWORD = /(?:^|;)\s*(?:Password|Pwd)\s*=\s*[^;\s]/i;

/** A keyed connection string's server: the value of its first server-naming key. */
const KEYED_SERVER = /(?:^|;)\s*(?:Server|Data Source|Host|Address|Addr)\s*=\s*([^;]*)/i;

/** A loopback host: the developer's own machine. */
function isLoopback(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^tcp:/, '').replace(/^\[|\]$/g, '').replace(/[,:]\d+$/, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h) || h === '(local)' || h === '.';
}

/**
 * What a connection string in a literal exposes: `none` when it carries no
 * password (it names a location, not a secret), `local` when its password
 * reaches only a loopback host, `remote` otherwise. A connection string that
 * is itself quoted inside the literal's text (`'const conn = connect("postgres://…")'`,
 * `'return "Server=…;Database=…"'`) is code or documentation held as a string,
 * not a connection the program opens, so it exposes nothing.
 *
 * @param value - The literal as written, delimiters included.
 * @returns The most any of its connection strings exposes.
 */
function connectionExposure(value: string): 'none' | 'local' | 'remote' {
  // The fact's `value` keeps the literal's own delimiters; only a quote inside
  // them opens a nested string.
  const delimited = value.length >= 2 && QUOTES.has(value[0]) && value[value.length - 1] === value[0];
  const text = delimited ? value.slice(1, -1) : value;
  let exposure: 'none' | 'local' | 'remote' = 'none';
  const note = (password: boolean, host: string): void => {
    if (!password) return;
    if (!isLoopback(host)) exposure = 'remote';
    else if (exposure === 'none') exposure = 'local';
  };
  for (const match of text.matchAll(new RegExp(DATABASE_URL.source, 'gi'))) {
    if (QUOTES.has(match.index > 0 ? text[match.index - 1] : '')) continue;
    const authority = match[0].slice(match[0].indexOf('://') + 3);
    const at = authority.lastIndexOf('@');
    const userinfo = at === -1 ? '' : authority.slice(0, at);
    const colon = userinfo.indexOf(':');
    note(colon !== -1 && colon < userinfo.length - 1, at === -1 ? authority : authority.slice(at + 1));
  }
  for (const pattern of KEYED_CONNECTION) {
    for (const match of text.matchAll(new RegExp(pattern.source, 'gi'))) {
      if (QUOTES.has(match.index > 0 ? text[match.index - 1] : '')) continue;
      const entry = text.slice(match.index).split(/["'`\n]/)[0];
      note(KEYED_PASSWORD.test(entry), KEYED_SERVER.exec(entry)?.[1] ?? '');
    }
  }
  return exposure;
}

/** Re-homes `checkGeneralPatterns`: flag connection-string literals, keying the
 *  symbol ordinal on `<fn>:hardcoded-connection` per file (the legacy detector
 *  ran once per AST, so two files sharing a function name do not collide). */
function detectHardcodedConnection(facts: readonly StringLiteralFact[]): Finding[] {
  const byFile = new Map<string, StringLiteralFact[]>();
  const exposureOf = new Map<StringLiteralFact, 'local' | 'remote'>();
  for (const lit of facts) {
    const exposure = connectionExposure(lit.value);
    if (exposure === 'none') continue;
    exposureOf.set(lit, exposure);
    const arr = byFile.get(lit.file) ?? [];
    arr.push(lit);
    byFile.set(lit.file, arr);
  }

  const findings: Finding[] = [];
  for (const lits of byFile.values()) {
    const ordinals = new Map<string, number>();
    for (const lit of lits) {
      const baseSym = `${lit.enclosingFunction}:hardcoded-connection`;
      const count = (ordinals.get(baseSym) ?? 0) + 1;
      ordinals.set(baseSym, count);
      const sym = count > 1 ? `${baseSym}:${count}` : baseSym;

      // A password that reaches only the developer's own machine is a weak
      // secret: still a pattern to move to configuration, not a leak.
      findings.push({
        ruleId: 'hardcoded-connection',
        severity: exposureOf.get(lit) === 'local' ? 'high' : 'critical',
        message:
          'Hardcoded database connection string detected. Use environment variables. ' +
          '(On Cloudflare Workers/D1, connection strings are injected via bindings.)',
        suggestion:
          'Read the connection string from configuration at runtime (`process.env.DATABASE_URL`, `os.Getenv("DATABASE_URL")`, or a binding on Cloudflare) and remove it from the source. ' +
          'If it holds a real password and this repository is shared, change that password as well. ' +
          'If it is a local fixture with no real credentials (a test or a local container), keep it and dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).',
        file: lit.file,
        line: lit.line,
        column: lit.column,
        symbol: sym,
      });
    }
  }
  return findings;
}

const hardcodedConnection: RuleDefinition<SecurityNeeds> = {
  id: 'hardcoded-connection',
  analyzer: 'data-access',
  needs: SECURITY_NEEDS,
  severity: 'critical',
  message: META.message,
  docs: META.docs,
  thresholds: META.thresholds,
  samples: META.samples,
  analyze(ctx): Finding[] {
    return detectHardcodedConnection(ctx.facts['string-literals']);
  },
};

/** The hardcoded-credential rules this slice migrates, in registry order. */
export const securityRules: readonly RuleDefinition<SecurityNeeds>[] = [
  hardcodedConnection,
];
