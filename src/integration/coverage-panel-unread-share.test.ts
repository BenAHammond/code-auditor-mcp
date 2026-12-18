/**
 * Integration: the coverage panel must not read clean over a tree it mostly
 * skipped. A tree of files with an extension no adapter knows (here `.zzq`)
 * plus one `.mjs` file is audited through the real CLI without
 * `--explain-skipped`; the panel line itself must name the unread share.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from '../__tests__/runCli.js';

/** Audit `dir` through the real CLI (JSON report to `dir/out`); returns the CLI result. */
async function auditDir(dir: string): ReturnType<typeof runCli> {
  return await runCli(`audit --path "${dir}" -f json -o "${dir}/out"`, dir);
}

/** The coverage panel line from the CLI's stdout (asserts it is present). */
function panelLine(stdout: string): string {
  const line = stdout.split('\n').find((l) => l.includes('── Coverage panel ──'));
  expect(line, `no coverage panel in:\n${stdout}`).toBeDefined();
  return line!;
}

describe('coverage panel — unread share (integration)', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'ca-panel-'));
  });

  afterEach(async () => {
    try { rmSync(testDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('names the files dropped as extension not known on the panel line', async () => {
    for (let i = 0; i < 5; i++) await writeFile(join(testDir, `m${i}.zzq`), `local x = ${i}\n`);
    await writeFile(join(testDir, 'tool.mjs'), 'export const a = 1;\n');
    const run = await auditDir(testDir);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(panelLine(run.stdout)).toContain('· 5 of 6 files not analyzed (extension not known)');
  });

  it('a fully-read tree prints the panel line with no unread share', async () => {
    await writeFile(join(testDir, 'a.ts'), 'export const a = 1;\n');
    const run = await auditDir(testDir);
    expect(run.exitCode, run.stderr).toBe(0);
    expect(panelLine(run.stdout)).not.toContain('not analyzed');
  });

  it('a .toml/.prisma-only tree reports no rule clean', async () => {
    await writeFile(join(testDir, 'Cargo.toml'), '[package]\nname = "x"\n');
    await writeFile(join(testDir, 'schema.prisma'), 'model U {\n  id Int @id\n}\n');
    // No exit-code assertion: a tree with no TypeScript trips the pre-existing
    // function-index zero-files failure (exit 2), which is not this card's concern.
    const run = await auditDir(testDir);
    expect(panelLine(run.stdout)).toMatch(/ 0 clean · /);
  });
});
