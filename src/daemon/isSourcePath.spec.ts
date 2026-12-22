/**
 * The daemon re-audits a watcher-flagged file only when isSourcePath says the
 * audit reads it. A dotenv file is read as `.env` whatever its suffix, so an
 * edited `.env.test` must count, or the hook serves diagnostics that never saw it.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { isSourcePath } from './core.js';

const ROOT = '/repo';

beforeAll(() => {
  initializeLanguages();
});

describe('isSourcePath', () => {
  it('an edited env file is re-audited', () => {
    for (const name of ['.env', '.env.test', 'config/.env.local', 'prod.env']) {
      expect(isSourcePath(`${ROOT}/${name}`, ROOT)).toBe(true);
    }
  });

  it('source files count, prose and infra paths do not', () => {
    expect(isSourcePath(`${ROOT}/src/app.ts`, ROOT)).toBe(true);
    expect(isSourcePath(`${ROOT}/README.md`, ROOT)).toBe(false);
    expect(isSourcePath(`${ROOT}/node_modules/x/.env`, ROOT)).toBe(false);
    expect(isSourcePath(`${ROOT}/.cache/index.db-wal`, ROOT)).toBe(false);
    expect(isSourcePath('/elsewhere/.env', ROOT)).toBe(false);
  });
});
