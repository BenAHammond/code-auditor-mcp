/**
 * A .codeauditor.json the loader cannot read as settings fails the run loudly
 * (exit 1, saying what to fix), like an unknown key: read as no config, it
 * silently switched off every invariant the project declared and let the
 * hook pass.
 *
 * Integration suite — the real CLI in-process, on the in-memory overlay.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { runCliInProcess } from '../../../test/hermetic/cli.js';

const ENV = { CODE_AUDITOR_TELEMETRY: '0', CLAUDE_PROJECT_DIR: undefined };
let project: string;

beforeAll(async () => {
  project = await realpath(await mkdtemp(join(tmpdir(), 'ca-config-errors-')));
  await mkdir(join(project, 'src'));
  await writeFile(join(project, 'package.json'), '{"name":"p","type":"module"}\n');
  await writeFile(join(project, 'src/a.ts'), 'export const x = 1;\n');
});
afterAll(async () => {
  await rm(project, { recursive: true, force: true });
});

describe('a .codeauditor.json that is not a settings object', () => {
  it.each([
    { what: 'truncated JSON', text: '{"rules":[ {"id":"x",', says: 'is not valid JSON' },
    { what: '"rules" as an object', text: '{"rules":{"id":"x"}}', says: '"rules" in' },
    { what: 'a top-level array', text: '[]', says: 'must hold a JSON object' },
  ])('fails the run: $what', async ({ text, says }) => {
    await writeFile(join(project, '.codeauditor.json'), text);
    const out = await runCliInProcess(['changed', '--json', 'src/a.ts'], { cwd: project, env: ENV });
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain(says);
  }, 60_000);
});
