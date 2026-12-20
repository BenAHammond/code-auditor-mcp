/**
 * `code-audit init` offers only rules the code keeps today, best-supported
 * first and at most ten; an accepted rule gates later edits with a message
 * naming its .codeauditor.json entry; without a terminal nothing is written.
 *
 * Hermetic: in-memory project, in-process CLI, a scripted `confirm`.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess } from '../../test/hermetic/cli.js';
import { CodeIndexDB } from '../codeIndexDB.js';
import { runInit, type InitIO } from './init.js';

const env = { CODE_AUDITOR_TELEMETRY: '0' };
const dirs: string[] = [];
afterEach(() => CodeIndexDB.resetInstance());
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Write files (relative path → content) into a fresh project with a package.json. */
function project(files: Record<string, string>): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-init-')));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'package.json'), '{"name":"init-fixture","type":"module"}\n');
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

/** `count` PascalCase exported functions spread over files in `dir`. */
function pascalExports(dir: string, count: number): Record<string, string> {
  const files: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    const file = `${dir}/Part${Math.floor(i / 6)}.ts`;
    files[file] = (files[file] ?? '') + `export function Widget${i}(): number {\n  return ${i};\n}\n`;
  }
  return files;
}

/** Terminal access with scripted answers, recording what init printed. */
function io(interactive: boolean, answer: (message: string) => boolean = () => false): InitIO & { lines: string[] } {
  const lines: string[] = [];
  return { interactive, lines, confirm: async (m) => answer(m), log: (l) => lines.push(l) };
}

/** Eleven directories of PascalCase exports, 20 to 30 per directory (src/d20 … src/d30). */
function elevenConventions(): string {
  let files: Record<string, string> = {};
  for (let n = 20; n <= 30; n++) files = { ...files, ...pascalExports(`src/d${n}`, n) };
  return project(files);
}

describe('code-audit init', () => {
  it('offers only rules that hold: at most 10, most cases first, each naming its directory and case count', async () => {
    const dir = elevenConventions();
    const sync = await runCliInProcess(['index', 'sync'], { cwd: dir, env });
    expect(sync.exitCode, sync.stderr).toBe(0);
    CodeIndexDB.resetInstance();
    const term = io(false);
    const outcome = await runInit(dir, term);
    expect(outcome.offered).toHaveLength(10);
    expect(outcome.offered.map((o) => o.support)).toEqual([30, 29, 28, 27, 26, 25, 24, 23, 22, 21]);
    expect(outcome.offered.map((o) => o.directory)).not.toContain('src/d20');
    for (const o of outcome.offered) {
      expect(term.lines.some((l) => l.includes(`${o.directory}/`) && l.includes(`${o.support} cases`))).toBe(true);
    }
  });

  it('an accepted proposal gates: a later edit that breaks it exits 2 naming the rule id and its .codeauditor.json entry', async () => {
    const dir = project(pascalExports('src/common', 24));
    const outcome = await runInit(dir, io(true, () => true));
    expect(outcome.accepted).toHaveLength(1);
    const id = outcome.accepted[0];
    const config = JSON.parse(readFileSync(path.join(dir, '.codeauditor.json'), 'utf8'));
    expect(config.rules.map((r: { id: string }) => r.id)).toEqual([id]);
    CodeIndexDB.resetInstance();
    writeFileSync(path.join(dir, 'src/common/late.ts'), 'export function lowerName(): number {\n  return 1;\n}\n');
    const changed = await runCliInProcess(['changed', '--json', 'src/common/late.ts'], { cwd: dir, env });
    expect(changed.exitCode, changed.stderr).toBe(2);
    expect(changed.stdout).toContain(id);
    expect(changed.stdout).toContain(`Rule \\"${id}\\" in .codeauditor.json`);
  });

  it('headless init writes nothing', async () => {
    const dir = project(pascalExports('src/common', 24));
    // The in-process CLI's stdin is not a terminal.
    const result = await runCliInProcess(['init'], { cwd: dir, env });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('src/common/');
    expect(result.stdout).toContain('nothing was written');
    expect(existsSync(path.join(dir, '.codeauditor.json'))).toBe(false);
  });

  it('keeps the rules an existing config already holds', async () => {
    const dir = project({
      ...pascalExports('src/common', 24),
      '.codeauditor.json': JSON.stringify({ rules: [{ id: 'no-lodash', kind: 'import-ban', severity: 'high', message: 'no lodash', module: 'lodash' }] }),
    });
    const outcome = await runInit(dir, io(true, () => true));
    const config = JSON.parse(readFileSync(path.join(dir, '.codeauditor.json'), 'utf8'));
    expect(config.rules.map((r: { id: string }) => r.id)).toEqual(['no-lodash', ...outcome.accepted]);
  });
});
