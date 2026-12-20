/**
 * Module boundaries the code keeps: mined from resolved imports, proposed as
 * module-boundary rules that the engine runs as written.
 * Hermetic: pure miner tests plus in-memory projects through the in-process CLI.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess } from '../../test/hermetic/cli.js';
import { CodeIndexDB } from '../codeIndexDB.js';
import { mineModuleBoundaries } from './boundaryMiner.js';

const env = { CODE_AUDITOR_TELEMETRY: '0' };
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const ROOT = '/p';
const many = (dir: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${ROOT}/${dir}/f${i}.ts`);

describe('mineModuleBoundaries', () => {
  it('keeps A ↛ B when B imports A from enough files and A never imports B', () => {
    const lib = many('src/lib', 20);
    const ui = many('src/ui', 20);
    const edges = ui.slice(0, 6).map((from, i) => ({ from, to: lib[i] }));
    const rows = mineModuleBoundaries([...lib, ...ui], edges, ROOT);
    expect(rows.map((r) => [r.antecedent, r.consequent, r.support])).toEqual([[`${ROOT}/src/lib`, `${ROOT}/src/ui`, 6]]);
  });

  it('keeps nothing when the guarded side imports the other once', () => {
    const lib = many('src/lib', 20);
    const ui = many('src/ui', 20);
    const edges = [...ui.slice(0, 6).map((from, i) => ({ from, to: lib[i] })), { from: lib[0], to: ui[0] }];
    expect(mineModuleBoundaries([...lib, ...ui], edges, ROOT)).toEqual([]);
  });

  it('keeps nothing when one side has fewer than 20 files, or fewer than 5 files import', () => {
    const lib = many('src/lib', 19);
    const ui = many('src/ui', 20);
    expect(mineModuleBoundaries([...lib, ...ui], ui.slice(0, 6).map((from, i) => ({ from, to: lib[i] })), ROOT)).toEqual([]);
    const lib20 = many('src/lib', 20);
    expect(mineModuleBoundaries([...lib20, ...ui], ui.slice(0, 4).map((from, i) => ({ from, to: lib20[i] })), ROOT)).toEqual([]);
  });

  it('reports only the outermost boundary, not the pairs nested inside it', () => {
    const lib = [...many('src/lib/db', 20), ...many('src/lib/util', 20)];
    const ui = [...many('src/ui/forms', 20), ...many('src/ui/pages', 20)];
    const edges = ui.map((from, i) => ({ from, to: lib[i] }));
    const rows = mineModuleBoundaries([...lib, ...ui], edges, ROOT);
    expect(rows.map((r) => [r.antecedent, r.consequent])).toEqual([[`${ROOT}/src/lib`, `${ROOT}/src/ui`]]);
  });
});

/** A project: src/lib (libFiles files) imported from the first 6 of 20 src/ui files. */
function layered(libFiles: number): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-boundary-mine-')));
  dirs.push(dir);
  const files: Record<string, string> = { 'package.json': '{"name":"layers","type":"module"}\n' };
  for (let i = 0; i < libFiles; i++) files[`src/lib/l${i}.ts`] = `/** l${i} */\nexport function l${i}(): number {\n  return ${i};\n}\n`;
  for (let i = 0; i < 20; i++) {
    files[`src/ui/u${i}.ts`] = i < 6
      ? `import { l${i} } from '../lib/l${i}.js';\n/** u${i} */\nexport function u${i}(): number {\n  return l${i}();\n}\n`
      : `/** u${i} */\nexport function u${i}(): number {\n  return ${i};\n}\n`;
  }
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

/** `audit` (which builds the import graph) then `conventions propose --json`: the module-boundary proposals. */
async function boundaries(dir: string): Promise<Array<{ id: string; kind: string; severity: string; from: string; to: string }>> {
  const audit = await runCliInProcess(['audit', '-f', 'json', '-o', path.join(dir, '.out')], { cwd: dir, env });
  expect([0, 2], audit.stderr).toContain(audit.exitCode);
  CodeIndexDB.resetInstance();
  const result = await runCliInProcess(['conventions', 'propose', '--json'], { cwd: dir, env });
  expect(result.exitCode, result.stderr).toBe(0);
  CodeIndexDB.resetInstance();
  return (JSON.parse(result.stdout) as Array<{ id: string; kind: string; severity: string; from: string; to: string }>).filter((r) => r.kind === 'module-boundary');
}

describe('conventions propose: module boundaries', () => {
  it('proposes src/lib ↛ src/ui when src/ui imports src/lib and never the reverse', async () => {
    const rules = await boundaries(layered(20));
    expect(rules.map((r) => [r.from, r.to, r.severity])).toEqual([['src/lib/**', 'src/ui/**', 'high']]);
    expect(rules[0].id).toBe('boundary-src-lib-not-src-ui');
  }, 90_000);

  it('a pasted boundary proposal fires: an edit importing src/ui from src/lib exits 2 naming the rule', async () => {
    const dir = layered(20);
    const rules = await boundaries(dir);
    writeFileSync(path.join(dir, '.codeauditor.json'), JSON.stringify({ rules }));
    writeFileSync(path.join(dir, 'src/lib/l0.ts'), "import { u0 } from '../ui/u0.js';\n/** l0 */\nexport function l0(): number {\n  return u0();\n}\n");
    const changed = await runCliInProcess(['changed', '--json', 'src/lib/l0.ts'], { cwd: dir, env });
    CodeIndexDB.resetInstance();
    expect(changed.exitCode, changed.stderr).toBe(2);
    expect(changed.stdout).toContain('boundary-src-lib-not-src-ui');
  }, 90_000);

  it('does not propose a pair whose one side has fewer than 20 files', async () => {
    expect(await boundaries(layered(19))).toEqual([]);
  }, 90_000);

  it('after only `index sync`, propose builds the import graph and still proposes the boundary', async () => {
    const dir = layered(20);
    const sync = await runCliInProcess(['index', 'sync'], { cwd: dir, env });
    expect(sync.exitCode, sync.stderr).toBe(0);
    const result = await runCliInProcess(['conventions', 'propose', '--json'], { cwd: dir, env });
    CodeIndexDB.resetInstance();
    expect(result.exitCode, result.stderr).toBe(0);
    const rules = (JSON.parse(result.stdout) as Array<{ id: string; kind: string }>).filter((r) => r.kind === 'module-boundary');
    expect(rules.map((r) => r.id)).toEqual(['boundary-src-lib-not-src-ui']);
  }, 90_000);
});
