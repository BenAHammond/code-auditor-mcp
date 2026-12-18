/**
 * A config-only edit reaches the edit-scoped config rules through a real
 * `runAudit`: the config joins the edit's lines without entering the parsed
 * file set, so a golangci YAML weakening is reported and an unrelated YAML
 * edit neither reports nor trips the zero-files gate.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { runAudit } from '../../auditRunner.js';

let dir = '';

type Violation = { rule?: string; severity?: string; file: string; line: number };

/** Every violation of an audit result, across its analyzers. */
const violationsOf = (result: { analyzerResults?: Record<string, { violations?: Violation[] }> }): Violation[] =>
  Object.values(result.analyzerResults ?? {}).flatMap((a) => a.violations ?? []);

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-config-edit-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 't');
  writeFileSync(join(dir, 'go.mod'), 'module shop\n\ngo 1.22\n');
  writeFileSync(join(dir, '.golangci.yml'), 'linters:\n  enable:\n    - govet\n  disable:\n    - gosec\n');
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  appendFileSync(join(dir, '.golangci.yml'), '    - errcheck\n');
  writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'on: push\njobs:\n  test:\n    runs-on: ubuntu-24.04\n');
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('config-only edit', () => {
  it('reports a linter disabled in .golangci.yml when only that file is audited', async () => {
    const result = await runAudit({ projectRoot: dir, scope: [join(dir, '.golangci.yml')] } as never);
    const found = violationsOf(result).filter((v) => v.rule === 'weakened-config');
    expect(found.map((v) => [v.file.replace(`${dir}/`, ''), v.line])).toEqual([['.golangci.yml', 6]]);
  });

  it('reports nothing for an unrelated YAML edit', async () => {
    const result = await runAudit({ projectRoot: dir, scope: [join(dir, '.github', 'workflows', 'ci.yml')] } as never);
    expect(violationsOf(result).filter((v) => v.severity === 'high')).toEqual([]);
  });
});
