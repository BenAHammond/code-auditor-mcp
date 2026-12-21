/**
 * A path-scoped ast-pattern invariant gates a real `changed` run: the audit
 * names files by absolute path, and the rule's repo-relative `path` glob must
 * still match them (it once never did, so such rules were silently dead).
 *
 * Hermetic: the CLI runs in-process on an in-memory project.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess } from '../../test/hermetic/cli.js';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const RULE = {
  id: 'no-fs-in-rules',
  kind: 'ast-pattern',
  severity: 'critical',
  message: 'rules touch no disk',
  pattern: "import $$$X from 'node:fs'",
  path: 'src/rules/**',
};
const SOURCE = "import { readFileSync } from 'node:fs';\n/** Reads. */\nexport const read = (): string => readFileSync('x', 'utf8');\n";

/** A project with the same fs import inside and outside the rule's glob. */
function project(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-ast-path-')));
  dirs.push(dir);
  mkdirSync(path.join(dir, 'src', 'rules'), { recursive: true });
  mkdirSync(path.join(dir, 'src', 'io'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'rules', 'a.ts'), SOURCE);
  writeFileSync(path.join(dir, 'src', 'io', 'b.ts'), SOURCE);
  writeFileSync(path.join(dir, '.codeauditor.json'), JSON.stringify({ rules: [RULE] }, null, 2));
  return dir;
}

describe('path-scoped ast-pattern in a changed run', () => {
  it('reports the in-glob file only, and gates with exit 2', async () => {
    const dir = project();
    const result = await runCliInProcess(['changed', '--json', 'src/rules/a.ts', 'src/io/b.ts'], { cwd: dir, env: { CODE_AUDITOR_TELEMETRY: '0' } });
    const report = JSON.parse(result.stdout) as { violations: Array<{ rule: string; file: string }> };
    const hits = report.violations.filter((v) => v.rule === 'no-fs-in-rules').map((v) => v.file);
    expect(hits).toEqual(['src/rules/a.ts']);
    expect(result.exitCode).toBe(2);
  }, 60_000);
});
