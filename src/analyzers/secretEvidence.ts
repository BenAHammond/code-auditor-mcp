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

/**
 * Why `classifySecret` judged a value to be a secret: it matches a known credential
 * format (named by `format`), or it sits in a credential-named context. The secrets rules
 * carry it into the finding.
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
  ['Slack token', /^xox[abposr]-(?=[A-Za-z-]*\d)[A-Za-z0-9-]{10,}$/],
  ['Google API key', /^AIza[0-9A-Za-z_-]{35}$/],
  // A random body always carries digits; a kebab-case class or id
  // (`sk-skeleton-loader-container`) does not.
  ['Anthropic API key', /^sk-ant-(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{32,}$/],
  ['OpenAI API key', /^sk-(?:(?:proj|svcacct|admin)-(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{40,}|(?=[A-Za-z]*\d)[A-Za-z0-9]{32,})$/],
  ['npm token', /^npm_[A-Za-z0-9]{36}$/],
  ['SendGrid API key', /^SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/],
  ['Twilio API key', /^SK[0-9a-f]{32}$/],
  ['JSON Web Token', /^eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/],
  ['bearer credential', /^Bearer\s+[A-Za-z0-9._~+/-]{16,}=*$/],
  // The header alone is a template (`-----BEGIN PRIVATE KEY-----\n...\n-----END…`):
  // a key carries base64 material after it, raw newlines or `\n` escapes between.
  ['private key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----(?:\s|\\n)*[A-Za-z0-9+/=]{16}/],
];

/**
 * Values their issuing vendor publishes as examples. The vendors' documentation
 * is the authority: no account can be protected by a value printed in it, so
 * none is reported. A closed list, each entry citing its source; anything else
 * is judged as usual.
 */
const DOCUMENTED_EXAMPLES = new Set([
  // Google Authenticator key-URI format documentation, the example TOTP secret.
  'JBSWY3DPEHPK3PXP',
  // AWS IAM documentation: the example access key id and secret access key.
  'AKIAIOSFODNN7EXAMPLE',
  'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
]);

/**
 * Whether the value is a vendor's published example credential.
 * @param value The literal value.
 * @returns True when it is on the documented-example list.
 */
export function isDocumentedExample(value: string): boolean {
  return DOCUMENTED_EXAMPLES.has(value.trim());
}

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

/** Words that mark a binding, key or field as holding a credential when the
 *  name ends with one (after any qualifiers, below): `dbPassword`,
 *  `WEBHOOK_SECRET`, `githubToken`, `STRIPE_SECRET_KEY`. A credential word
 *  earlier in the name describes something else: `ACCESS_TOKEN_STORAGE_KEY`
 *  names a storage key, `tokenEndpoint` an endpoint. */
const CREDENTIAL_WORDS = [
  'password', 'passwd', 'passphrase', 'secret', 'secretkey', 'apikey', 'accesskey', 'privatekey', 'awskey',
  'signingkey', 'sessionkey', 'encryptionkey', 'token', 'credential', 'credentials', 'authorization', 'bearer',
];
/** Trailing words that qualify a credential name without changing what it
 *  holds (`DB_PASSWORD_PROD`, `apiKeyValue`, `token2`). */
const QUALIFIER_WORDS = new Set([
  'value', 'val', 'str', 'string', 'raw', 'plain', 'plaintext', 'prod', 'production', 'dev', 'development',
  'test', 'staging', 'live', 'local', 'default', 'old', 'new', 'current', 'primary', 'secondary',
]);
/** Name endings that describe a credential rather than hold one
 *  (`passwordLabel`, `tokenType`, `secretName`, `apiKeyHeader`). */
const DESCRIBES_NOT_HOLDS = /(?:name|label|field|type|header|param|placeholder|length|count|regex|pattern|url|uri|path|route|endpoint|selector|prefix|id|ids|kind|policy|expiry|expiresat|ttl|version)$/;

/** A name split into lower-case words: camelCase, snake_case, kebab-case, dots. */
function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((w) => w.length > 0)
    .map((w) => w.toLowerCase());
}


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
  const words = nameWords(name);
  while (words.length > 1 && (QUALIFIER_WORDS.has(words[words.length - 1]) || /^\d+$/.test(words[words.length - 1]))) words.pop();
  const n = words.join('');
  if (n === 'pwd' || n.endsWith('pwd')) return true;
  return CREDENTIAL_WORDS.some((w) => n.endsWith(w)) && !DESCRIBES_NOT_HOLDS.test(n);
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

/** A symbol that is not separator punctuation. In a path, package or URL
 *  (`@scope/pkg`, `/a/b/`, `https://…`) the punctuation `/ @ :` joins readable
 *  words — structure, not entropy; elsewhere (`p@ss:word`) it is evidence. */
const HARD_SYMBOL = /[^A-Za-z0-9\-_.\s]/;
const STRUCTURAL_SYMBOL = /[^A-Za-z0-9\-_.\s/@:]/;

/** Values in a recognisable non-credential format: a CSS function
 *  (`var(--brand-500)`, `rgb(0 0 0)`), a hex colour, a CSS length or duration,
 *  or a template placeholder — a word in a template's delimiters (`[NAME]`,
 *  `{{ name }}`, `<name>`, `${NAME}`, `%NAME%`), the text a fill replaces,
 *  or a masked display value — a run of mask characters with at most a short
 *  visible prefix and suffix (`••••••••7f2a`, `sk_live_****1234`,
 *  `xxxxxxxx-4242`), the redacted form a UI shows instead of the key.
 *  The mirror image of the credential formats: evidence of what a value is. */
const NON_CREDENTIAL_FORMATS: readonly RegExp[] = [
  /^(?:\[[A-Za-z][A-Za-z _.-]*\]|\{\{?\s*[A-Za-z][A-Za-z _.-]*\s*\}?\}|<[A-Za-z][A-Za-z _.-]*>|\$\{[A-Za-z_][A-Za-z_.]*\}|%[A-Za-z_][A-Za-z_]*%)$/,
  /^[a-z-]+\(.*\)$/i,
  /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i,
  /^-?\d*\.?\d+(?:px|rem|em|%|vh|vw|ch|ms|s|pt)$/,
  /^[A-Za-z0-9_-]{0,12}(?:[•●∙·*]{4,}|[xX]{6,})-?[A-Za-z0-9]{0,6}$/,
  // A Go struct tag (`json:"-"`, `db:"secret,omitempty"`), with or without its backticks.
  /^`?[A-Za-z][\w-]*:"[^"]*"(?:\s+[A-Za-z][\w-]*:"[^"]*")*`?$/,
];

/** Words that ask a reader to fill the value in (`your-api-key-here`,
 *  `replace_me`, `example-token`). */
const FILL_IN_WORDS = new Set(['your', 'here', 'replace', 'changeme', 'change', 'insert', 'enter', 'example', 'sample', 'placeholder', 'dummy', 'fake', 'todo', 'xxx']);

/** A fill-in instruction rather than a value: two or more separated plain
 *  words (a word may carry up to three digits, as in `neo4j` or `base64`, and
 *  a number of at most three digits stands alone, as in `min-32-chars`), one of
 *  them a fill-in word. A generated secret never reads as words, and a longer
 *  number (`app-secret-2024`) keeps a hand-picked password reported. */
function isFillInInstruction(value: string): boolean {
  const words = value.toLowerCase().split(/[-_.]+/).filter(Boolean);
  return words.length >= 2
    && words.every((w) => (/^[a-z][a-z\d]*$/.test(w) && (w.match(/\d/g) ?? []).length <= 3) || /^\d{1,3}$/.test(w))
    && words.some((w) => FILL_IN_WORDS.has(w));
}

/** Value evidence for a credential context: a digit or a hard symbol, no
 *  whitespace-separated words (a sentence is a message, not a key), and not a
 *  recognisable non-credential format. No length floor: `password = "abc123"`
 *  is a hardcoded password however weak; a value too short to carry a digit or
 *  symbol and a word (four characters) is not judged. */
function carriesSecretValue(value: string): boolean {
  const t = value.trim();
  if (t.length < 4 || /\s/.test(t)) return false;
  if (NON_CREDENTIAL_FORMATS.some((f) => f.test(t)) || isFillInInstruction(t)) return false;
  const symbols = t.includes('/') ? STRUCTURAL_SYMBOL : HARD_SYMBOL;
  return /\d/.test(t) || symbols.test(t);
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
  if (isDocumentedExample(value)) return null;
  const format = credentialFormat(value);
  if (format) return { kind: 'credential-format', format };
  if (credentialContext && carriesSecretValue(value)) return { kind: 'credential-context' };
  return null;
}
