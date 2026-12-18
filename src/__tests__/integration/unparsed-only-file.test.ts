/**
 * An audit whose only file fails to parse reports the parse failure. It used to
 * report a dark analyzer instead ("function-index matched zero source files"),
 * blaming the tool for a file it could not read.
 */

import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { runCli } from '../runCli.js';

const dir = mkdtempSync(join(tmpdir(), 'ca-unparsed-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('an audit whose only file fails to parse', () => {
  it('reports the parse failure, not a dark analyzer, and exits non-zero', async () => {
    writeFileSync(join(dir, 'Broken.lua'), 'local function broken(\n  return 1\nend end end\n');
    const { stderr, exitCode } = await runCli(`audit --path "${dir}" -f json -o "${join(dir, 'out')}"`, dir);
    expect(stderr).toContain('Broken.lua');
    expect(stderr).toMatch(/Parse-failure: 1 file/);
    expect(stderr).not.toContain('Zero-files failure');
    expect(exitCode).not.toBe(0);
  }, 60_000);
});
