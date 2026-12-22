/**
 * Committed dotenv files are read for hardcoded secrets: `.env.test` with a
 * real-looking password is the most direct way a credential reaches a repo,
 * and discovery used to skip these files entirely (`.env` has no extension,
 * `.env.test` reads as `.test`).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import picomatch from 'picomatch';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runSecretsSlice } from '../phase/runner.js';
import { formatFor } from '../phase/formats.js';
import { extractEnvSecretCandidates, countEnvAssignments } from '../phase/envCandidates.js';
import { sourceExtensionOf, ENV_FILE_GLOBS } from '../utils/fileDiscovery.js';
import { isEnvFileName } from '../utils/globLists.js';
import { getDefaultConfig } from '../config/defaults.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

async function secrets(path: string, content: string) {
  return (await runSecretsSlice([{ path, content }])).filter((f) => f.ruleId === 'hardcoded-secret');
}

describe('env files: which names count', () => {
  it('accepts .env, .env.<suffix> and <name>.env, and nothing else', () => {
    for (const name of ['.env', '.env.test', '.env.production.local', 'prod.env', 'configmap.env']) expect(isEnvFileName(name)).toBe(true);
    for (const name of ['env', '.envrc', 'environment.ts', 'my.env.ts', '.env-cmdrc']) expect(isEnvFileName(name)).toBe(false);
  });

  it('dispatches every env name as the .env extension and the env format', () => {
    expect(sourceExtensionOf('backend/.env.test')).toBe('.env');
    expect(sourceExtensionOf('/abs/.env')).toBe('.env');
    expect(sourceExtensionOf('src/a.ts')).toBe('.ts');
    expect(formatFor('backend/.env.test')).toBe('env');
    expect(formatFor('infra/prod/configmap.env')).toBe('env');
  });

  it('the default include globs match the env names discovery accepts', () => {
    const included = picomatch(getDefaultConfig().includePaths ?? [], { dot: true });
    for (const p of ['.env', 'backend/.env.test', 'infra/k8s/prod/configmap.env']) expect(included(p)).toBe(true);
    expect(ENV_FILE_GLOBS.length).toBeGreaterThan(0);
  });
});

describe('env files: reading KEY=value lines', () => {
  const file = (source: string) => ({ file: '.env.test', format: 'env' as const, source });

  it('reads export, quotes and inline comments as dotenv does', () => {
    const c = extractEnvSecretCandidates(file('export API_TOKEN="a b#c"\nLOG=debug # level\n# comment\n\nEMPTY=\n'));
    expect(c.map((x) => x.position === 'assignment' && [x.name, x.value, x.line])).toEqual([['API_TOKEN', 'a b#c', 1], ['LOG', 'debug', 2]]);
  });

  it('counts value lines independently, so an unreadable line is a shortfall', () => {
    const f = file('GOOD=1\nBAD KEY=2\n');
    expect(countEnvAssignments(f)).toBe(2);
    expect(extractEnvSecretCandidates(f)).toHaveLength(1);
  });
});

describe('env files: hardcoded-secret', () => {
  it('reports a committed real-looking password, and says to stop committing the file', async () => {
    const fs = await secrets('backend/.env.test', 'DATABASE_HOST=localhost\nWAREHOUSE_TEST_PASSWORD=Qx7pLm2vNw9rTb4kYs8z\n');
    expect(fs).toHaveLength(1);
    expect(fs[0].line).toBe(2);
    expect(fs[0].message).toContain('.env.test is committed and sets WAREHOUSE_TEST_PASSWORD');
    expect(fs[0].message).toContain('git rm --cached');
    expect(fs[0].message).toContain('.env.example');
    expect(fs[0].message).toContain('rotate the credential');
    expect(fs[0].message).not.toContain('process.env');
  });

  it('env-file secret fix says stop tracking it', async () => {
    const fs = await secrets('backend/.env.test', 'WAREHOUSE_TEST_PASSWORD=Qx7pLm2vNw9rTb4kYs8z\n');
    expect(fs).toHaveLength(1);
    const fix = fs[0].resolution?.summary ?? '';
    expect(fix).toContain('`git rm --cached .env.test`');
    expect(fix).toContain('a .env.example');
    expect(fix).toContain('rotate WAREHOUSE_TEST_PASSWORD');
    expect(fix).not.toContain('environment variable');
    expect(fix).not.toContain('process.env');
  });

  it('leaves placeholders and non-credential keys alone', async () => {
    expect(await secrets('.env.example', 'DB_PASSWORD=changeme\nAPI_KEY=your-api-key-here\nSECRET_KEY=\nLOG_LEVEL=debug\n')).toEqual([]);
  });

  it('reads fill-in instructions with numbers in them as placeholders', async () => {
    expect(await secrets('.env.example', 'AUTH_SECRET=your-random-secret-here-min-32-chars\nTOKEN=replace_me_with_64_chars\n')).toEqual([]);
  });

  it('still reports a hand-picked password that merely contains words', async () => {
    expect(await secrets('.env', 'DB_PASSWORD=app-secret-2024\n')).toHaveLength(1);
    expect(await secrets('.env', 'DB_PASSWORD=hsdeY7kQ2mXp5vLt9nPaQ\n')).toHaveLength(1);
  });

  it('reads fill-in words that carry digits (neo4j, base64) as placeholders', async () => {
    expect(await secrets('.env.example', 'GRAPH_PASSWORD=your-neo4j-password\nJWT_SECRET_KEY=CHANGE_ME_USE_OPENSSL_RAND_BASE64_32\n')).toEqual([]);
  });

  it('never reports a vendor-published example credential', async () => {
    expect(await secrets('.env', 'AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n')).toEqual([]);
  });

  it('reads a private-key header around no key material as a template, and a real block as a key', async () => {
    expect(await secrets('.env.example', 'SIGNING_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\\n...\\n-----END PRIVATE KEY-----"\n')).toEqual([]);
    const body = ['MIIEvQ', 'IBADANBgkq'].join('');
    expect(await secrets('.env', `SIGNING_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\\n${body}\\n-----END PRIVATE KEY-----"\n`)).toHaveLength(1);
  });
});
