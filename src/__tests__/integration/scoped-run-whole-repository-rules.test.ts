/**
 * Whole-repository rules on a scoped run, end to end.
 *
 * `unreferenced-module` judges an absence across every file: "no module
 * imports this one". A scoped run (a hook's `changed`, an explicit file list)
 * reads only its files, so it cannot establish that absence.
 * - A full audit still reports a module nothing imports.
 * - A scoped run reports no unreferenced-module finding, even for a module whose
 *   only importer lies outside the scope, and attaches no per-file note either.
 *   Every edited module would otherwise carry one.
 * - The scoped run's coverage reports the rule `notApplicable` once, saying a
 *   full audit decides it.
 * - `changed -p <root>` run from another directory audits the named project.
 *
 * Integration suite: real runAudit and the in-process CLI on the in-memory
 * filesystem.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { runAudit } from '../../auditRunner.js';
import { runCliInProcess } from '../../../test/hermetic/cli.js';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';

const ENV = { CODE_AUDITOR_TELEMETRY: '0', CODE_AUDITOR_HOOK: undefined, CLAUDE_PROJECT_DIR: undefined };

let project: string;
let elsewhere: string;

/** Every unreferenced-module finding's file, project-relative. */
function unreferenced(result: Awaited<ReturnType<typeof runAudit>>): string[] {
  return Object.values(result.analyzerResults)
    .flatMap((r) => r.violations)
    .filter((v) => v.rule === 'unreferenced-module')
    .map((v) => v.file.slice(project.length + 1))
    .sort();
}

describe('whole-repository rules on a scoped run', () => {
  beforeAll(async () => {
    initializeLanguages();
    await initParsers();
    project = await realpath(await mkdtemp(join(tmpdir(), 'ca-scoped-')));
    elsewhere = await realpath(await mkdtemp(join(tmpdir(), 'ca-elsewhere-')));
    for (const [rel, text] of Object.entries({
      'package.json': JSON.stringify({ name: 'scoped', version: '1.0.0', main: 'src/index.ts' }),
      '.codeauditor.json': JSON.stringify({
        rules: [{ id: 'no-lodash', kind: 'import-ban', severity: 'critical', module: 'lodash', message: 'Use the standard library' }],
      }),
      'src/index.ts': "import { move } from './move.js';\n\n/** Runs one move. */\nexport function run(): number {\n  return move(1);\n}\n",
      'src/move.ts': '/** Moves by one step. */\nexport function move(n: number): number {\n  return n + 1;\n}\n',
      'src/orphan.ts': '/** Nothing imports this. */\nexport function orphan(n: number): number {\n  return n - 1;\n}\n',
      'src/bad.ts': "import { chunk } from 'lodash';\n\n/** Splits a list in two. */\nexport function halves(xs: number[]): number[][] {\n  return chunk(xs, 2);\n}\n",
    })) {
      await mkdir(join(project, rel, '..'), { recursive: true });
      await writeFile(join(project, rel), text);
    }
  }, 60_000);

  afterAll(async () => {
    await rm(project, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  });

  it('a full audit reports the module nothing imports, and only it', async () => {
    const result = await runAudit({ projectRoot: project, scope: 'all', writeToLedger: false });
    expect(unreferenced(result)).toEqual(['src/bad.ts', 'src/orphan.ts']);
  }, 60_000);

  it('a scoped run reports no finding and no per-file note, and says once that a full audit decides', async () => {
    const files = [join(project, 'src/move.ts'), join(project, 'src/orphan.ts')];
    const result = await runAudit({ projectRoot: project, scope: files, writeToLedger: false });
    expect(unreferenced(result)).toEqual([]);
    const notes = (result.metadata.diagnostics ?? []).filter((d) => d.analyzerName === 'dependency-graph');
    expect(notes).toEqual([]);
    const cov = result.metadata.coverage?.find((c) => c.ruleId === 'unreferenced-module');
    expect(cov).toMatchObject({ state: 'notApplicable', count: 0 });
    expect(cov?.reason).toMatch(/judges the whole repository and this run is scoped/);
  }, 60_000);

  it('a hook-style `changed` on one clean module answers with nothing at all', async () => {
    const out = await runCliInProcess(['changed', '--json', 'src/move.ts'], { cwd: project, env: ENV });
    expect(out.exitCode).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({ violations: [], diagnostics: [] });
  }, 60_000);

  it('`changed -p <root>` from another directory audits the named project', async () => {
    const out = await runCliInProcess(['changed', '--stdin', '--json', '-p', project], {
      cwd: elsewhere, env: ENV, stdin: `${join(project, 'src/bad.ts')}\n`,
    });
    expect(out.exitCode).toBe(2);
    const rules = (JSON.parse(out.stdout) as { violations: Array<{ rule: string; line: number }> }).violations
      .map((v) => `${v.rule} ${v.line}`);
    expect(rules).toContain('no-lodash 1');
  }, 60_000);
});
