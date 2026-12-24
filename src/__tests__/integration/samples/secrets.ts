/**
 * hardcoded-secret end to end, in TypeScript and Go: documented credential
 * formats are secrets under any name; a credential name needs value evidence;
 * placeholders, labels, checksums, masks, published example keys and values
 * served as a response body are not secrets; the message says why, what to
 * do and what if it is wrong. They replace the secrets unit spec.
 *
 * Credential-format values are assembled from parts, so no literal in this
 * file is itself credential-shaped.
 */
import type { CaseSample, CaseSamples } from './types.js';

const STRIPE = ['sk', 'live', '51HxQ2eZvKYlo2C0aBcDeFgHi'].join('_');
const GITHUB = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
const AWS_EXAMPLE = ['AK', 'IAIOSFODNN7EXAMPLE'].join('');
const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'].join('.');
const PEM = ['-----BEGIN RSA PRIVATE', `KEY-----\n${['MIIEow', 'IBAAKCAQEA'].join('')}\n-----END RSA PRIVATE`, 'KEY-----'].join(' ');
const PROOF = 'fixture-proof-0123-4567-89ab';

let n = 0;
/** A TypeScript case in a file of its own. */
const ts = (name: string, code: string, more: Partial<CaseSample> = {}): CaseSample => ({ name, path: `s${n++}.ts`, code, ...more });
/** A Go case in a package directory of its own. */
const go = (name: string, code: string, more: Partial<CaseSample> = {}): CaseSample => ({ name, path: `g${n++}/p.go`, code, ...more });
/** A case that raises exactly one finding. */
const one = (name: string, code: string, mentions: string[] = []): CaseSample => ts(name, code, { count: 1, mentions });

const DECLARE = `const CHALLENGE_TOKEN = '${PROOF}';\n`;
const goHandler = (body: string): string => `package web\n\nimport (\n\t"fmt"\n\t"net/http"\n)\n\nconst challengeToken = "${PROOF}"\n\n`
  + `func proof(w http.ResponseWriter, r *http.Request) {\n${body}\n}\n\nvar _ = fmt.Sprint\n`;

/** Secret cases by rule ID. */
export const SECRET_CASES: CaseSamples = {
  'hardcoded-secret': {
    invalid: [
      one('a provider token is a secret whatever the binding is named', `const stripeClient = '${STRIPE}';\n`, ['stripeClient', 'Stripe key']),
      one('a provider token passed straight into a call', `declare class Stripe { constructor(k: string) }\nnew Stripe('${STRIPE}');\n`),
      one('a site found by name and by format is reported once', `const apiKey = '${STRIPE}';\n`),
      one('a JWT', `const x = '${JWT}';\n`),
      one('a PEM private key', `const k = \`${PEM}\`;\n`),
      one('a near copy of the published TOTP example is judged', "const setup = { secret: 'JBSWY3DPEHPK3PXQ' };\n"),
      one('a credential-named binding with a real-looking value', "const password = 'hunter2Secret9';\n"),
      one('a credential word inside a name', "const dbPassword = 'hunter2Secret9';\n", ['process.env.DB_PASSWORD']),
      one('a credential word ending a property name', "const cfg = { webhookSecret: 'whs3cr3t-91f0' };\n"),
      one('a field assignment to a credential-named member', "declare const cfg: { apiKey: string };\ncfg.apiKey = 'k3y-0f-the-day';\n"),
      one('a value typed beside a credential selector', "declare const page: { type(s: string, v: string): Promise<void> };\nawait page.type('#password', 'vyy8AUVvish34Fq');\n"),
      one('a real value after a Go wire-field selector', "declare function goJsonWireField(a: string, b: string): unknown;\ngoJsonWireField('Secret', 'q7Lm2Xv9Rt4Kp8Zw');\n"),
      ...([['DB_PASSWORD'], ['githubToken'], ['refreshToken'], ['STRIPE_SECRET_KEY'], ['AWS_KEY'], ['DB_PASSWORD_PROD'], ['apiKeyValue']] as const)
        .map(([name]) => one(`${name} is a credential name`, `const ${name} = 'hunter2Secret9';\n`)),
      one('no length floor: a short value under a credential name', "const apiKey = 'abc123';\n"),
      one('punctuation is evidence', "const password = 'p@ss:word';\n"),
      one('a delimited secret is still one', "const password = '[hunter2]';\n"),
      one('a few mask characters do not make a mask', "const apiKey = 'ab**9f3kq7zz';\n"),
      one('a served value also passed to an outbound call', `${DECLARE}declare const app: any; declare const url: string;\napp.get('/p', (c: any) => c.text(CHALLENGE_TOKEN));\nfetch(url, { headers: { authorization: CHALLENGE_TOKEN } });\n`),
      one('a value written by a receiver that is not a route callback parameter', `${DECLARE}declare const items: any[];\nitems.map((c) => c.text(CHALLENGE_TOKEN));\n`),
      one('an exported value whose other uses are unseen', `export ${DECLARE}declare const app: any;\napp.get('/p', (c: any) => c.text(CHALLENGE_TOKEN));\n`),
      one('a value that is never used', DECLARE),
      one('a documented credential format, even when served', `const CHALLENGE_TOKEN = '${STRIPE}';\ndeclare const app: any;\napp.get('/p', (c: any) => c.text(CHALLENGE_TOKEN));\n`),
      one('the value directly after a credential selector, and the message says so', "declare const page: { fill(s: string, v: string): Promise<void> };\nawait page.fill('#password', 'Hunter2!x9');\n",
        ['directly after the credential selector "#password"', 'If it is test input', 'process.env.PASSWORD']),
      one('names the credential name, the environment reference and rotation', "const dbPassword = 'Hunter2!x9';\n",
        ['assigned to "dbPassword", a credential name', 'process.env.DB_PASSWORD', 'rotate it', 'rename the binding']),
      one('a provider-format token is told to be revoked', `const client = '${GITHUB}';\n`, ['matches the GitHub token format', 'revoke it at the provider']),
      go('a provider token in a Go const, with a Go remedy', `package p\n\nconst stripeKey = "${STRIPE}"\n`, { count: 1, mentions: ['os.Getenv("STRIPE_KEY")'] }),
      go('a token passed into a Go call and a credential-named struct field', `package p\n\nfunc f() {\n\tclient := github.NewClient("${GITHUB}")\n\t_ = Config{DBPassword: "hunter2Secret9"}\n\t_ = client\n}\n`, { count: 2 }),
      go('a served Go value also set as an outbound request header',
        goHandler('\tw.Write([]byte(challengeToken))\n\treq, _ := http.NewRequest("GET", "https://example.com", nil)\n\treq.Header.Set("Authorization", challengeToken)\n\t_ = req'), { count: 1 }),
    ],
    valid: [
      ts('the published authenticator TOTP example', "const setup = { secret: 'JBSWY3DPEHPK3PXP' };\n"),
      ts('the published AWS example key, in any literal', `const id = '${AWS_EXAMPLE}';\n`),
      ts('a Go struct tag after a credential selector', "declare function goJsonWireField(a: string, b: string): unknown;\ngoJsonWireField('Secret', '`json:\"-\"`');\n"),
      ts('a db struct tag after a credential selector', "declare function wire(a: string, b: string): unknown;\nconst tag = wire('Password', 'db:\"password,omitempty\"');\n"),
      ...([
        ['a placeholder word', "const apiKey = 'changeme';"],
        ['a placeholder template', "const apiKey = 'your-api-key';"],
        ['an env-var reference', 'const apiKey = process.env.API_KEY;'],
        ['a UI label', "const label = 'API Key';"],
        ['a name that describes a credential', "const tokenType = 'Bearer';"],
        ['a credential header name', "const authorizationHeader = 'X-Auth-Token-2';"],
        ['a sentence', "const password = 'Enter your password (8+ chars)';"],
        ['a checksum under a neutral name', "const checksum = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';"],
        ['a UUID under a neutral name', "const requestId = '123e4567-e89b-12d3-a456-426614174000';"],
        ['a random value under a neutral name', "const buildId = 'a1b2c3d4e5f6';"],
        ['an export name mapped to its package', "const imports = { SecurePassword: '@scope/auth', generateToken: '@scope/auth' };"],
        ['a path marker', "const POWER_PATH_TOKEN = '/powers/';"],
        ['an operation-named binding', "const getAntiCSRFToken = 'x9-handler';"],
      ] as const).map(([what, code]) => ts(what, `${code}\n`)),
      ...(['passwordLabel', 'generateToken', 'tokenizer', 'ACCESS_TOKEN_STORAGE_KEY', 'tokenVersion'] as const)
        .map((name) => ts(`${name} is not a credential name`, `const ${name} = 'hunter2Secret9';\n`)),
      ...(['var(--brand-500)', '#1a2b3c', '16px', '@scope/pkg'] as const)
        .map((value) => ts(`${value} is a recognisable non-credential format`, `const apiKey = '${value}';\n`)),
      ...(['[TOKEN]', '{{ api_key }}', '<password>', '${SECRET}', '%PASSWORD%'] as const)
        .map((value) => ts(`${value} is a template placeholder`, `const apiKey = '${value}';\n`)),
      ...(['sk-skeleton-loader-container', 'sk-onboarding-step-header-title-wrapper', 'sk-proj-onboarding-step-header-title-wrapper-large', 'sk-ant-design-system-button-primary-large'] as const)
        .map((value) => ts(`a kebab-case class ${value} is not a provider key`, `const cls = '${value}';\n`)),
      ...([['bullets with a visible suffix', '••••••••••••••••7f2a'], ['a provider prefix, asterisks and a suffix', 'sk_live_****1234'], ['x-masking with a suffix', 'xxxxxxxx-4242']] as const)
        .map(([what, value]) => ts(`a masked display value: ${what}`, `const apiKey = '${value}';\n`)),
      ts('served only by c.text() in a route callback', `${DECLARE}declare const app: any;\napp.get('/.well-known/challenge', (c: any) => c.text(CHALLENGE_TOKEN));\n`),
      ts('served only by res.send() in an Express handler', `${DECLARE}declare const router: any;\nrouter.get('/proof', (req: any, res: any) => { res.send(CHALLENGE_TOKEN); });\n`),
      ts('a credential word that is unrelated data in another argument slot', "declare function sample(...a: unknown[]): void;\nsample('81000417', 'Jo Rivera', 'Acme Supplies', 'Authorization', 2950);\n"),
      ts('a selector names only the argument directly after it', "declare function setField(...a: unknown[]): void;\nsetField('password', 3, 'Hunter2!x9');\n"),
      go('the placeholders a Go template fill replaces', 'package p\n\nimport "strings"\n\nfunc fill(sig, name string) *strings.Replacer {\n\treturn strings.NewReplacer("[PASSWORD]", sig, "[DATED]", name)\n}\n'),
      go('a Go checksum and a label', 'package p\n\nconst sum = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"\nconst passwordLabel = "Password 1"\n'),
      go('a Go value served only by w.Write to an http.ResponseWriter', goHandler('\tw.Write([]byte(challengeToken))')),
      go('a Go value served only by fmt.Fprint(w, …)', goHandler('\tfmt.Fprint(w, challengeToken)')),
    ],
  },
};
