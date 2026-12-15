/**
 * What makes a string literal a credential — judged from the value first.
 *
 * Two kinds of evidence, in order of strength:
 *
 * 1. **A credential format.** Provider-issued tokens have documented shapes
 *    (`sk_live_…`, `ghp_…`, `AKIA…`, `xoxb-…`), and JWTs and PEM private keys
 *    are recognisable on sight. A literal in one of these formats is a
 *    credential wherever it appears and whatever it is named.
 *
 * 2. **A random-looking value in a credential context.** An unknown-format key
 *    is only distinguishable from a checksum, a UUID or a build hash by where
 *    it sits: bound to a credential-ish name (`dbPassword`, `webhookSecret`),
 *    or passed beside a credential selector. Context is required here, and the
 *    value must still carry evidence (a digit or a non-separator symbol), so a
 *    label like `"API Key"` or a word like `"changeme"` is never a secret.
 *
 * No suppression lists: a value is a secret because evidence says so, never
 * merely because nothing excluded it.
 */

export type SecretEvidence =
  | { readonly kind: 'credential-format'; readonly format: string }
  | { readonly kind: 'credential-context' };

/** Documented token formats, matched against the whole trimmed value. */
const CREDENTIAL_FORMATS: ReadonlyArray<readonly [format: string, pattern: RegExp]> = [
  ['AWS access key ID', /^(?:AKIA|ASIA)[0-9A-Z]{16}$/],
  ['GitHub token', /^(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}$/],
  ['GitHub fine-grained token', /^github_pat_[A-Za-z0-9_]{50,}$/],
  ['Stripe key', /^(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}$/],
  ['Slack token', /^xox[abposr]-[A-Za-z0-9-]{10,}$/],
  ['Google API key', /^AIza[0-9A-Za-z_-]{35}$/],
  ['Anthropic API key', /^sk-ant-[A-Za-z0-9_-]{20,}$/],
  ['OpenAI API key', /^sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}$/],
  ['npm token', /^npm_[A-Za-z0-9]{36}$/],
  ['SendGrid API key', /^SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/],
  ['Twilio API key', /^SK[0-9a-f]{32}$/],
  ['JSON Web Token', /^eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/],
  ['bearer credential', /^Bearer\s+[A-Za-z0-9._~+/-]{16,}=*$/],
  ['private key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/],
];

/**
 * The documented format this value is in, if any.
 *
 * @param value The literal value.
 * @returns The format's name, or null when it matches none.
 */
export function credentialFormat(value: string): string | null {
  const t = value.trim();
  for (const [format, pattern] of CREDENTIAL_FORMATS) if (pattern.test(t)) return format;
  return null;
}

/** Words that mark a binding, key or field as holding a credential. Matched as
 *  substrings of the normalised name, so `dbPassword`, `WEBHOOK_SECRET` and
 *  `githubToken` all qualify. */
const CREDENTIAL_WORDS = [
  'password', 'passwd', 'passphrase', 'secret', 'apikey', 'accesskey', 'privatekey',
  'signingkey', 'sessionkey', 'encryptionkey', 'token', 'credential', 'authorization', 'bearer',
];
/** Name endings that describe a credential rather than hold one
 *  (`passwordLabel`, `tokenType`, `secretName`, `apiKeyHeader`). */
const DESCRIBES_NOT_HOLDS = /(?:name|label|field|type|header|param|placeholder|length|count|regex|pattern|url|uri|path|route|endpoint|selector|prefix|id|ids|kind|policy|expiry|expiresat|ttl)$/;

const normalise = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '');

/** A name that starts with a verb names an operation on a credential
 *  (`generateToken`, `getAntiCSRFToken`, `validatePassword`), not a stored one. */
const OPERATION_NAME = /^(?:get|set|generate|create|make|build|fetch|load|read|parse|validate|verify|check|is|has|use|handle|on|to|from|hash|encode|decode|encrypt|decrypt|sign|issue|revoke|rotate|reset|clear|delete|remove|update|save|store|send|request|with)[A-Z_]/;

/**
 * Does this name mark its value as a credential?
 *
 * @param name The binding, key or parameter name.
 * @returns True when the name says it holds a credential.
 */
export function isCredentialName(name: string): boolean {
  if (OPERATION_NAME.test(name)) return false;
  const n = normalise(name);
  if (n === 'pwd') return true;
  return CREDENTIAL_WORDS.some((w) => n.includes(w)) && !DESCRIBES_NOT_HOLDS.test(n);
}

/**
 * Is this string a credential *field selector* (`#password`, `.api_key`,
 * `input[name=token]`)?
 *
 * @param text The literal text.
 * @returns True for a selector that targets a credential field.
 */
export function isCredentialSelector(text: string): boolean {
  let core = text.trim().replace(/^['"]|['"]$/g, '').replace(/^[.#]/, '').trim();
  const bracket = core.match(/\[([^[\]]+)\]$/);
  if (bracket) core = bracket[1];
  core = core.replace(/^name\s*=\s*["']?|["']?$/gi, '').replace(/["']/g, '').trim();
  return /^[A-Za-z][\w-]*$/.test(core) && isCredentialName(core);
}

/** A symbol that is not separator punctuation. Path, package and URL
 *  punctuation (`/ @ : .`) joins readable words (`@scope/pkg`, `/a/b/`); it is
 *  structure, not entropy. */
const HARD_SYMBOL = /[^A-Za-z0-9\-_.\s/@:]/;

/** Value evidence for a credential context: a digit or a hard symbol, and no
 *  whitespace-separated words (a sentence is a message, not a key). */
function carriesSecretValue(value: string): boolean {
  const t = value.trim();
  if (t.length < 8 || /\s/.test(t)) return false;
  return /\d/.test(t) || HARD_SYMBOL.test(t);
}

/**
 * Classify a string literal. `credentialContext` is true when the literal is
 * bound to a credential name or passed beside a credential selector.
 *
 * @param value The literal value.
 * @param credentialContext Whether a credential name or selector accompanies it.
 * @returns The evidence that it is a secret, or null.
 */
export function classifySecret(value: string, credentialContext: boolean): SecretEvidence | null {
  const format = credentialFormat(value);
  if (format) return { kind: 'credential-format', format };
  if (credentialContext && carriesSecretValue(value)) return { kind: 'credential-context' };
  return null;
}
