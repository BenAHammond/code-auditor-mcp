/**
 * What `changed` is pointed at must be judged, or the run must say it could
 * not judge it: a directory, a relative path named from outside the project,
 * and a bare run that has no git work tree and no index all read as clean
 * passes (exit 0) before.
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
let elsewhere: string;

beforeAll(async () => {
  project = await realpath(await mkdtemp(join(tmpdir(), 'ca-changed-paths-')));
  elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'ca-changed-elsewhere-')));
  await mkdir(join(project, 'src'));
  await writeFile(join(project, 'package.json'), '{"name":"p","type":"module"}\n');
  await writeFile(join(project, '.codeauditor.json'), JSON.stringify({
    rules: [{ id: 'no-lodash', kind: 'import-ban', severity: 'critical', module: 'lodash', message: 'Use the standard library' }],
  }));
  await writeFile(join(project, 'src/a.ts'), "import _ from 'lodash';\n\n/** One. */\nexport const x = _.identity(1);\n");
});
afterAll(async () => {
  await rm(project, { recursive: true, force: true });
  await rm(elsewhere, { recursive: true, force: true });
});

describe('changed', () => {
  it('refuses a directory, saying to pass its files', async () => {
    const out = await runCliInProcess(['changed', '--json', 'src'], { cwd: project, env: ENV });
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain('takes files, not directories');
  }, 60_000);

  it('reads a relative path against the project -p names, not the current directory', async () => {
    const out = await runCliInProcess(['changed', '--json', '-p', project, 'src/a.ts'], { cwd: elsewhere, env: ENV });
    expect(out.exitCode).toBe(2);
  }, 60_000);

  it('exits 1 when a bare run has no git work tree and no index to tell what changed', async () => {
    const out = await runCliInProcess(['changed', '--json'], { cwd: project, env: { ...ENV, XDG_CACHE_HOME: join(elsewhere, 'cache') } });
    expect(out.exitCode).toBe(1);
    expect(out.stderr).toContain('Cannot determine what changed');
  }, 60_000);
});
