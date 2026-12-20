/**
 * A full audit persists the conventions it mined, so `conventions list` and
 * `conventions propose` work without a separate `index sync`. A scoped
 * `changed` run (the edit hook) does not mine.
 *
 * Hermetic: the CLI runs in-process on an in-memory project.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess } from '../../test/hermetic/cli.js';

const env = { CODE_AUDITOR_TELEMETRY: '0' };
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A project whose src/common/ holds 24 PascalCase exported functions. */
function project(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-conv-audit-')));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'package.json'), '{"name":"conv-fixture","type":"module"}\n');
  mkdirSync(path.join(dir, 'src', 'common'), { recursive: true });
  for (let i = 0; i < 24; i++) {
    writeFileSync(path.join(dir, 'src', 'common', `W${i}.ts`), `export function Widget${i}(): number {\n  return ${i};\n}\n`);
  }
  return dir;
}

/** Parsed `conventions list --json` for the project. */
async function listed(dir: string): Promise<Array<{ domain: string; pattern?: string; directory?: string }>> {
  const result = await runCliInProcess(['conventions', 'list', '--json'], { cwd: dir, env });
  expect(result.exitCode, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

describe('conventions after an audit', () => {
  it('a full audit fills the table: list and propose see the conventions with no index sync', async () => {
    const dir = project();
    const audit = await runCliInProcess(['audit', '--path', dir, '--format', 'json', '--output', path.join(dir, 'out')], { cwd: dir, env });
    expect(audit.exitCode, audit.stderr).toBe(0);

    const rows = await listed(dir);
    expect(rows.some((c) => c.domain === 'naming' && c.pattern === 'PascalCase' && c.directory?.endsWith(path.join('src', 'common'))), JSON.stringify(rows).slice(0, 400)).toBe(true);

    const propose = await runCliInProcess(['conventions', 'propose', '--json'], { cwd: dir, env });
    expect(propose.exitCode, propose.stderr).toBe(0);
    expect(JSON.parse(propose.stdout).map((r: { path: string }) => r.path)).toContain('src/common/*');
  }, 90_000);

  it('a scoped changed run does not mine', async () => {
    const dir = project();
    const changed = await runCliInProcess(['changed', '--json', 'src/common/W0.ts'], { cwd: dir, env });
    expect([0, 2], changed.stderr).toContain(changed.exitCode);
    expect(await listed(dir)).toEqual([]);
  }, 90_000);
});
