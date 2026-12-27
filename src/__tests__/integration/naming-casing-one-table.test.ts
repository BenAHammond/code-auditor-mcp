/**
 * Mining and the naming rule it proposes read one casing table: a name whose
 * word after an underscore starts with a digit (`MAX_2X`) is UPPER_SNAKE to
 * the miner, which counts it toward the directory's convention, and to the
 * proposed rule, which accepts it.
 *
 * Integration suite: the CLI runs in-process on an in-memory project.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess } from '../../../test/hermetic/cli.js';

const env = { CODE_AUDITOR_TELEMETRY: '0' };
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A project whose src/limits/ exports MAX_2X and 23 more constants named SIZE_<n>X, one per file. */
function project(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-casing-')));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'package.json'), '{"name":"casing-fixture","type":"module"}\n');
  mkdirSync(path.join(dir, 'src', 'limits'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'limits', 'max.ts'), '/** Twice the base. */\nexport const MAX_2X = (): number => 2;\n');
  for (let i = 1; i < 24; i++) {
    writeFileSync(path.join(dir, 'src', 'limits', `size${i}.ts`), `/** ${i} times the base. */\nexport const SIZE_${i}X = (): number => ${i};\n`);
  }
  return dir;
}

describe('one casing table for mining and the proposed naming rule', () => {
  it('MAX_2X counts toward the mined UPPER_SNAKE convention, and the proposed rule accepts it', async () => {
    const dir = project();
    const audit = await runCliInProcess(['audit', '--path', dir, '--format', 'json', '--output', path.join(dir, 'out')], { cwd: dir, env });
    expect(audit.exitCode, audit.stderr).toBe(0);

    const list = await runCliInProcess(['conventions', 'list', '--json'], { cwd: dir, env });
    expect(list.exitCode, list.stderr).toBe(0);
    const naming = (JSON.parse(list.stdout) as Array<{ domain: string; pattern?: string; directory?: string; support?: number }>)
      .filter((c) => c.domain === 'naming' && c.directory?.endsWith(path.join('src', 'limits')));
    expect(naming.map((c) => [c.pattern, c.support])).toEqual([['UPPER_SNAKE', 24]]);

    const propose = await runCliInProcess(['conventions', 'propose', '--json'], { cwd: dir, env });
    expect(propose.exitCode, propose.stderr).toBe(0);
    const rule = (JSON.parse(propose.stdout) as Array<{ path: string; exports?: string; message: string }>).find((r) => r.path === 'src/limits/*');
    expect(rule, propose.stdout).toBeDefined();
    expect(rule?.message).toContain('use UPPER_SNAKE (all 24 today do)');
    expect(new RegExp(rule?.exports ?? '^$').test('MAX_2X')).toBe(true);
  }, 90_000);
});
