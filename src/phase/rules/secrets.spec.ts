/**
 * hardcoded-secret — value-first credential detection, in TypeScript and Go.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../../languages/index.js';
import { runSecretsSlice } from '../runner.js';
import { classifySecret, credentialFormat, isCredentialName } from '../../analyzers/secretEvidence.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** Credential-format fixtures are assembled from parts, so no literal in this
 *  spec is itself credential-shaped (the rule under test would report it). */
const STRIPE = ['sk', 'live', '51HxQ2eZvKYlo2C0aBcDeFgHi'].join('_');
const GITHUB = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');

async function findings(content: string, path = 'secrets.ts') {
  return (await runSecretsSlice([{ path, content }])).filter((f) => f.ruleId === 'hardcoded-secret');
}

describe('hardcoded-secret — credential formats are secrets anywhere', () => {
  it('flags a provider token whatever the binding is named', async () => {
    const fs = await findings(`const stripeClient = '${STRIPE}';`);
    expect(fs).toHaveLength(1);
    expect(fs[0].message).toContain('stripeClient');
    expect(fs[0].message).toContain('Stripe key');
  });

  it('flags a provider token passed straight into a call', async () => {
    const fs = await findings(`new Stripe('${STRIPE}');`);
    expect(fs).toHaveLength(1);
  });

  it('reports a site found by name and by format once', async () => {
    expect(await findings(`const apiKey = '${STRIPE}';`)).toHaveLength(1);
  });

  it('flags a JWT and a PEM private key', async () => {
    const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'].join('.');
    expect(await findings(`const x = '${jwt}';`)).toHaveLength(1);
    const pem = ['-----BEGIN RSA PRIVATE', `KEY-----\n${['MIIEow', 'IBAAKCAQEA'].join('')}\n-----END RSA PRIVATE`, 'KEY-----'].join(' ');
    expect(await findings(`const k = \`${pem}\`;`)).toHaveLength(1);
  });
});

describe('hardcoded-secret — vendor-published example credentials', () => {
  it('does not report the authenticator documentation TOTP secret, and reports a near copy', async () => {
    expect(await findings("const setup = { secret: 'JBSWY3DPEHPK3PXP' };")).toEqual([]);
    expect(await findings("const setup = { secret: 'JBSWY3DPEHPK3PXQ' };")).toHaveLength(1);
  });

  it('does not report AWS documentation example keys in any literal', async () => {
    expect(await findings(`const id = '${['AK', 'IAIOSFODNN7EXAMPLE'].join('')}';`)).toEqual([]);
  });
});

describe('hardcoded-secret — credential context needs value evidence', () => {
  it('flags a credential-named binding with a real-looking value', async () => {
    expect(await findings("const password = 'hunter2Secret9';")).toHaveLength(1);
  });

  it('matches credential words inside a name', async () => {
    expect(await findings("const dbPassword = 'hunter2Secret9';")).toHaveLength(1);
    expect(await findings("const cfg = { webhookSecret: 'whs3cr3t-91f0' };")).toHaveLength(1);
  });

  it('flags a field assignment to a credential-named member', async () => {
    expect(await findings("cfg.apiKey = 'k3y-0f-the-day';")).toHaveLength(1);
  });

  it('flags a value typed beside a credential selector', async () => {
    expect(await findings("await page.type('#password', 'vyy8AUVvish34Fq');")).toHaveLength(1);
  });

  it('a Go struct tag after a credential selector is not a credential; a real value there still is', async () => {
    expect(await findings("expect(goJsonWireField('Secret', '`json:\"-\"`')).toBeNull();")).toEqual([]);
    expect(await findings("const tag = wire('Password', 'db:\"password,omitempty\"');")).toEqual([]);
    expect(await findings("expect(goJsonWireField('Secret', 'q7Lm2Xv9Rt4Kp8Zw')).toBeNull();")).toHaveLength(1);
  });

  it('names the environment variable from the binding', async () => {
    const [f] = await findings("const dbPassword = 'hunter2Secret9';");
    expect(f.resolution?.summary).toContain('process.env.DB_PASSWORD');
  });
});

describe('hardcoded-secret — stays quiet without evidence', () => {
  it.each([
    ["a placeholder word", "const apiKey = 'changeme';"],
    ["a placeholder template", "const apiKey = 'your-api-key';"],
    ["an env-var reference", 'const apiKey = process.env.API_KEY;'],
    ["a UI label", "const label = 'API Key';"],
    ["a name that describes a credential", "const tokenType = 'Bearer';"],
    ["a credential header name", "const authorizationHeader = 'X-Auth-Token-2';"],
    ["a sentence", "const password = 'Enter your password (8+ chars)';"],
    ["a checksum under a neutral name", "const checksum = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';"],
    ["a UUID under a neutral name", "const requestId = '123e4567-e89b-12d3-a456-426614174000';"],
    ["a random value under a neutral name", "const buildId = 'a1b2c3d4e5f6';"],
    ["an export name mapped to its package", "const imports = { SecurePassword: '@scope/auth', generateToken: '@scope/auth' };"],
    ["a path marker", "const POWER_PATH_TOKEN = '/stadium_powers/';"],
    ["an operation-named binding", "const getAntiCSRFToken = 'x9-handler';"],
  ])('%s', async (_what, code) => {
    expect(await findings(code)).toEqual([]);
  });
});

describe('hardcoded-secret — Go', () => {
  it('flags a provider token in a Go const, with a Go remedy', async () => {
    const fs = await findings(`package p\n\nconst stripeKey = "${STRIPE}"\n`, 'p.go');
    expect(fs).toHaveLength(1);
    expect(fs[0].resolution?.summary).toContain('os.Getenv("STRIPE_KEY")');
  });

  it('flags a token passed into a Go call and a credential-named struct field', async () => {
    const src = `package p\n\nfunc f() {\n\tclient := github.NewClient("${GITHUB}")\n\t_ = Config{DBPassword: "hunter2Secret9"}\n\t_ = client\n}\n`;
    expect(await findings(src, 'p.go')).toHaveLength(2);
  });

  it('stays quiet on the placeholders a template fill replaces', async () => {
    const src = 'package p\n\nimport "strings"\n\nfunc fill(sig, name string) *strings.Replacer {\n\treturn strings.NewReplacer("[PASSWORD]", sig, "[DATED]", name)\n}\n';
    expect(await findings(src, 'p.go')).toEqual([]);
  });

  it('stays quiet on a Go checksum and a label', async () => {
    const src = 'package p\n\nconst sum = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"\nconst passwordLabel = "Password 1"\n';
    expect(await findings(src, 'p.go')).toEqual([]);
  });
});

describe('secretEvidence', () => {
  it('recognises documented formats', () => {
    expect(credentialFormat(STRIPE)).toBe('Stripe key');
    expect(credentialFormat(GITHUB)).toBe('GitHub token');
    expect(credentialFormat(['AK', 'IAIOSFODNN7EXAMPLE'].join(''))).toBe('AWS access key ID');
    expect(credentialFormat('hello world')).toBeNull();
  });

  it('reads a name as a credential when it ends with a credential word, after qualifiers', () => {
    expect(isCredentialName('DB_PASSWORD')).toBe(true);
    expect(isCredentialName('githubToken')).toBe(true);
    expect(isCredentialName('refreshToken')).toBe(true);
    expect(isCredentialName('STRIPE_SECRET_KEY')).toBe(true);
    expect(isCredentialName('AWS_KEY')).toBe(true);
    expect(isCredentialName('DB_PASSWORD_PROD')).toBe(true);
    expect(isCredentialName('apiKeyValue')).toBe(true);
    expect(isCredentialName('tokenType')).toBe(false);
    expect(isCredentialName('passwordLabel')).toBe(false);
    expect(isCredentialName('generateToken')).toBe(false);
    expect(isCredentialName('tokenizer')).toBe(false);
    expect(isCredentialName('ACCESS_TOKEN_STORAGE_KEY')).toBe(false); // names a storage key
    expect(isCredentialName('tokenVersion')).toBe(false);
  });

  it('needs value evidence in a credential context, with no length floor', () => {
    expect(classifySecret('changeme', true)).toBeNull();
    expect(classifySecret('hunter2Secret9', true)).toEqual({ kind: 'credential-context' });
    expect(classifySecret('hunter2Secret9', false)).toBeNull();
    expect(classifySecret('abc123', true)).toEqual({ kind: 'credential-context' });
    expect(classifySecret('p@ss:word', true)).toEqual({ kind: 'credential-context' });
  });

  it('reads a recognisable non-credential format as no evidence', () => {
    expect(classifySecret('var(--brand-500)', true)).toBeNull();
    expect(classifySecret('#1a2b3c', true)).toBeNull();
    expect(classifySecret('16px', true)).toBeNull();
    expect(classifySecret('@scope/pkg', true)).toBeNull();
  });

  it('reads a template placeholder as no evidence, and a delimited secret as one', () => {
    for (const p of ['[TOKEN]', '{{ api_key }}', '<password>', '${SECRET}', '%PASSWORD%']) {
      expect(classifySecret(p, true)).toBeNull();
    }
    expect(classifySecret('[hunter2]', true)).toEqual({ kind: 'credential-context' });
  });

  it('does not read a kebab-case class or id as a provider key', () => {
    expect(credentialFormat('sk-skeleton-loader-container')).toBeNull();
    expect(credentialFormat('sk-onboarding-step-header-title-wrapper')).toBeNull();
    expect(credentialFormat('sk-proj-onboarding-step-header-title-wrapper-large')).toBeNull();
    expect(credentialFormat('sk-ant-design-system-button-primary-large')).toBeNull();
  });
});

describe('hardcoded-secret — a value served as a response body is published, not a secret', () => {
  // An obviously fake value that still carries evidence (digits, hyphens), so
  // each case is judged by where the value goes, not by its shape.
  const PROOF = 'fixture-proof-0123-4567-89ab';
  const declare = `const CHALLENGE_TOKEN = '${PROOF}';\n`;

  it('is not reported when its only use is c.text() in a route callback', async () => {
    const src = `${declare}app.get('/.well-known/challenge', (c) => c.text(CHALLENGE_TOKEN));\n`;
    expect(await findings(src)).toEqual([]);
  });

  it('is not reported when its only use is res.send() in an Express handler', async () => {
    const src = `${declare}router.get('/proof', (req, res) => { res.send(CHALLENGE_TOKEN); });\n`;
    expect(await findings(src)).toEqual([]);
  });

  it('is reported when it is also passed to an outbound call', async () => {
    const src = `${declare}app.get('/p', (c) => c.text(CHALLENGE_TOKEN));\n`
      + `fetch(url, { headers: { authorization: CHALLENGE_TOKEN } });\n`;
    expect(await findings(src)).toHaveLength(1);
  });

  it('is reported when the receiver is not a route callback parameter', async () => {
    const src = `${declare}items.map((c) => c.text(CHALLENGE_TOKEN));\n`;
    expect(await findings(src)).toHaveLength(1);
  });

  it('is reported when the binding is exported (its other uses are unseen)', async () => {
    const src = `export ${declare}app.get('/p', (c) => c.text(CHALLENGE_TOKEN));\n`;
    expect(await findings(src)).toHaveLength(1);
  });

  it('is reported when it is never used', async () => {
    expect(await findings(declare)).toHaveLength(1);
  });

  it('a documented credential format is reported even when served', async () => {
    const src = `const CHALLENGE_TOKEN = '${STRIPE}';\napp.get('/p', (c) => c.text(CHALLENGE_TOKEN));\n`;
    expect(await findings(src)).toHaveLength(1);
  });

  const goHandler = (body: string) => `package web\n\nimport (\n\t"fmt"\n\t"net/http"\n)\n\nconst challengeToken = "${PROOF}"\n\n`
    + `func proof(w http.ResponseWriter, r *http.Request) {\n${body}\n}\n\nvar _ = fmt.Sprint\n`;

  it('Go: is not reported when its only use is w.Write([]byte(…)) to an http.ResponseWriter', async () => {
    expect(await findings(goHandler('\tw.Write([]byte(challengeToken))'), 'web.go')).toEqual([]);
  });

  it('Go: is not reported when written with fmt.Fprint(w, …)', async () => {
    expect(await findings(goHandler('\tfmt.Fprint(w, challengeToken)'), 'web.go')).toEqual([]);
  });

  it('Go: is reported when it is also set as an outbound request header', async () => {
    const body = '\tw.Write([]byte(challengeToken))\n\treq, _ := http.NewRequest("GET", "https://example.com", nil)\n\treq.Header.Set("Authorization", challengeToken)\n\t_ = req';
    expect(await findings(goHandler(body), 'web.go')).toHaveLength(1);
  });
});

describe('hardcoded-secret — a masked display value is a redaction, not a key', () => {
  it.each([
    ['bullets with a visible suffix', '••••••••••••••••7f2a'],
    ['a provider prefix, asterisks and a suffix', 'sk_live_****1234'],
    ['x-masking with a suffix', 'xxxxxxxx-4242'],
  ])('%s is not reported under a credential name', async (_label, value) => {
    expect(await findings(`const apiKey = '${value}';`)).toEqual([]);
  });

  it('a value with only a few mask characters is still judged', async () => {
    expect(await findings(`const apiKey = 'ab**9f3kq7zz';`)).toHaveLength(1);
  });
});

describe('hardcoded-secret — a selector names only the argument after it', () => {
  it('does not report a call whose credential word is unrelated data in another slot', async () => {
    // A demo row: an order number, a customer, a vendor and a status that
    // happens to be the word "Authorization".
    const fs = await findings(`sample('81000417', 'Jo Rivera', 'Acme Supplies', 'Authorization', 2950);`);
    expect(fs).toEqual([]);
  });

  it('reports the value directly after a credential selector, and says so', async () => {
    const fs = await findings(`await page.fill('#password', 'Hunter2!x9');`);
    expect(fs).toHaveLength(1);
    expect(fs[0].message).toContain('directly after the credential selector "#password"');
    expect(fs[0].message).toContain('If it is test input');
    expect(fs[0].message).toContain('process.env.PASSWORD');
  });

  it('counts argument positions across non-string arguments', async () => {
    // 'Hunter2!x9' is not next to the selector: a number sits between them.
    expect(await findings(`setField('password', 3, 'Hunter2!x9');`)).toEqual([]);
  });
});

describe('hardcoded-secret — the message says why, what to do, and what if it is wrong', () => {
  it('names the credential name, the environment reference and rotation', async () => {
    const fs = await findings(`const dbPassword = 'Hunter2!x9';`);
    expect(fs).toHaveLength(1);
    expect(fs[0].message).toContain('assigned to "dbPassword", a credential name');
    expect(fs[0].message).toContain('process.env.DB_PASSWORD');
    expect(fs[0].message).toContain('rotate it');
    expect(fs[0].message).toContain('rename the binding');
  });

  it('tells a provider-format token to be revoked', async () => {
    const fs = await findings(`const client = '${GITHUB}';`);
    expect(fs[0].message).toContain('matches the GitHub token format');
    expect(fs[0].message).toContain('revoke it at the provider');
  });
});
