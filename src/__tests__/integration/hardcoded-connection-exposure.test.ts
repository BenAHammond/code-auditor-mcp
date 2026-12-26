/**
 * hardcoded-connection weighs what a connection string exposes. One with no
 * password names a location, not a secret, so it is not reported. A password
 * that reaches only a loopback host is a weak secret, reported at high. A
 * password for any other host stays critical.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, writeFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** The hardcoded-connection findings' severities for one file holding `connect(<url>)`. */
async function severities(url: string): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-hardcoded-connection-'));
  try {
    await writeFile(join(dir, 'db.ts'), `import { connect } from 'pg-connect';\n\n/** Opens the connection. */\nexport const conn = connect('${url}');\n`);
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    return Object.values(result.analyzerResults ?? {})
      .flatMap((a) => a.violations ?? [])
      .filter((v) => v.rule === 'hardcoded-connection')
      .map((v) => v.severity);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('hardcoded-connection weighs what the connection string exposes', () => {
  it('a credential-free URL is not reported', async () => {
    expect(await severities('postgres://localhost/test')).toEqual([]);
  });

  it('a keyed connection string with no password is not reported', async () => {
    expect(await severities('Server=db.internal.example;Database=app;Integrated Security=true')).toEqual([]);
  });

  it('a localhost URL with a password is high, not critical', async () => {
    expect(await severities('postgres://postgres:pw@localhost:5432/app')).toEqual(['high']);
  });

  it('a remote URL with a password stays critical', async () => {
    expect(await severities('postgres://app:pw@db.internal.example:5432/app')).toEqual(['critical']);
  });
});
