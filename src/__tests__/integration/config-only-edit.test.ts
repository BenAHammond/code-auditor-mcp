/**
 * A config-only edit reaches the edit-scoped config rules through a real
 * `runAudit`: the config joins the edit's lines without entering the parsed
 * file set, so a golangci YAML weakening is reported and an unrelated YAML
 * edit neither reports nor trips the zero-files gate.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeGit } from '../../../test/hermetic/git.js';
import { runAudit } from '../../auditRunner.js';

let dir = '';

type Violation = { rule?: string; severity?: string; file: string; line: number };

/** Every violation of an audit result, across its analyzers. */
const violationsOf = (result: { analyzerResults?: Record<string, { violations?: Violation[] }> }): Violation[] =>
  Object.values(result.analyzerResults ?? {}).flatMap((a) => a.violations ?? []);

/** The working tree's edit against HEAD, as `git diff -U0` prints it per file. */
const DIFFS: Record<string, string> = {
  '.golangci.yml': ['diff --git a/.golangci.yml b/.golangci.yml', '--- a/.golangci.yml', '+++ b/.golangci.yml', '@@ -5,0 +6 @@', '+    - errcheck', ''].join('\n'),
  '.github/workflows/ci.yml': ['diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml', '--- a/.github/workflows/ci.yml', '+++ b/.github/workflows/ci.yml', '@@ -4 +4 @@', '-    runs-on: ubuntu-latest', '+    runs-on: ubuntu-24.04', ''].join('\n'),
};

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-config-edit-')));
  writeFileSync(join(dir, 'go.mod'), 'module shop\n\ngo 1.22\n');
  writeFileSync(join(dir, '.golangci.yml'), 'linters:\n  enable:\n    - govet\n  disable:\n    - gosec\n');
  mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
  writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n');
  appendFileSync(join(dir, '.golangci.yml'), '    - errcheck\n');
  writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'on: push\njobs:\n  test:\n    runs-on: ubuntu-24.04\n');
});

/** git for a repository at `dir` with one commit; the working tree differs from it by DIFFS (all files tracked). */
beforeEach(() => {
  fakeGit(({ args }) => {
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${dir}\n`;
    if (args[0] === 'rev-parse' && args[1] === '--verify') return '0123456789abcdef0123456789abcdef01234567\n';
    if (args[0] === 'diff' && args.includes('-U0')) {
      const files = args.slice(args.indexOf('--') + 1);
      const all = files.includes('.') ? Object.keys(DIFFS) : files.map((f) => f.replace(`${dir}/`, ''));
      return all.map((f) => DIFFS[f] ?? '').join('');
    }
    if (args[0] === 'diff' && args.includes('--name-only')) return ''; // no file deleted
    if (args[0] === 'ls-files' && args.includes('--full-name')) return '';
    return undefined;
  });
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
