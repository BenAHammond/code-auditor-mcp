/**
 * circular-dependency over module imports: two TS files that import values from
 * each other are a cycle even when no function calls across them; imports that
 * TypeScript erases (type-only, or of names published only as types, directly or
 * through a barrel) are not edges. Hermetic: in-memory projects, in-process CLI.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess } from '../../test/hermetic/cli.js';
import { importCycleGroups } from '../phase/rules/dependencyGraph.js';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A project of the given files (path → source) with a package.json. */
function project(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-import-cycles-')));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'package.json'), '{"name":"cycles","type":"module"}\n');
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

/** The circular-dependency messages a full audit of the project reports. */
async function cycles(dir: string): Promise<string[]> {
  const out = path.join(dir, '.ca-out');
  await runCliInProcess(['audit', '-f', 'json', '-o', out], { cwd: dir, env: { CODE_AUDITOR_TELEMETRY: '0', XDG_CACHE_HOME: path.join(dir, '.ca-cache') } });
  const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf8')) as {
    analyzerResults: Record<string, { violations?: Array<{ rule: string; message: string }> }>;
  };
  return (report.analyzerResults['dependency-graph']?.violations ?? []).filter((v) => v.rule === 'circular-dependency').map((v) => v.message);
}

const A_VALUE = "import { B_NAME } from './b.js';\n/** a */\nexport const A_NAME = 'a';\n/** label */\nexport function label(): string {\n  return A_NAME + B_NAME;\n}\n";

describe('circular-dependency: import cycles', () => {
  it('reports two files that import values from each other, with no calls between them', async () => {
    const dir = project({
      'src/a.ts': A_VALUE,
      'src/b.ts': "import { A_NAME } from './a.js';\n/** b */\nexport const B_NAME = 'b' + A_NAME;\n",
    });
    expect(await cycles(dir)).toEqual(['Circular import: src/a.ts → src/b.ts → src/a.ts.']);
  }, 60_000);

  it('does not count an `import type` as an edge, even of a class', async () => {
    const dir = project({
      'src/a.ts': "import { B_NAME } from './b.js';\n/** A helper. */\nexport class Helper {\n  n = B_NAME;\n}\n",
      'src/b.ts': "import type { Helper } from './a.js';\n/** b */\nexport const B_NAME = 'b';\n/** read */\nexport function read(h: Helper): string {\n  return h.n;\n}\n",
    });
    expect(await cycles(dir)).toEqual([]);
  }, 60_000);

  it('does not count an import of names a barrel re-exports only as types', async () => {
    const dir = project({
      'src/index.ts': "export * from './a.js';\n",
      'src/a.ts': "import { B_NAME } from './b.js';\n/** A shape. */\nexport interface Shape { n: string }\n/** label */\nexport function label(): string {\n  return B_NAME;\n}\n",
      'src/b.ts': "import { Shape } from './index.js';\n/** b */\nexport const B_NAME = 'b';\n/** read */\nexport function read(s: Shape): string {\n  return s.n;\n}\n",
    });
    expect(await cycles(dir)).toEqual([]);
  }, 60_000);

  it('does not report a one-way import', async () => {
    const dir = project({
      'src/a.ts': A_VALUE,
      'src/b.ts': "/** b */\nexport const B_NAME = 'b';\n",
    });
    expect(await cycles(dir)).toEqual([]);
  }, 60_000);

  it('reports a cycle that functions call round once, as the call cycle only', async () => {
    const dir = project({
      'src/a.ts': "import { b } from './b.js';\n/** a */\nexport function a(n: number): number {\n  return n > 0 ? b(n - 1) : 0;\n}\n",
      'src/b.ts': "import { a } from './a.js';\n/** b */\nexport function b(n: number): number {\n  return n > 0 ? a(n - 1) : 1;\n}\n",
    });
    expect(await cycles(dir)).toEqual(['a → b']);
  }, 60_000);
});

describe('importCycleGroups', () => {
  it('finds each strongly connected group of two or more files, and no singletons', () => {
    const e = (target: string) => ({ target, line: 1 });
    const groups = importCycleGroups({ a: [e('b')], b: [e('c')], c: [e('a'), e('d')], d: [e('e')], e: [] });
    expect(groups).toEqual([['a', 'b', 'c']]);
  });
});
