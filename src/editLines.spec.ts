import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { fakeGit } from '../test/hermetic/git.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { editLines, onAddedLine, parseAddedLines } from './editLines.js';
import { enabledPhaseRules, resolvePhaseThresholds } from './phase/config.js';
import { deriveCoverage } from './phase/coverage.js';
import { MIGRATED_RULES } from './phase/rules/registry.js';

const ESCAPE = 'const a = x as any;\n';

/** A repository at `dir` whose working tree differs from HEAD by `diff`; `untracked` are new files (repo-relative). */
function repo(dir: string, diff: string, untracked: string[] = []): void {
  fakeGit(({ args }) => {
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${dir}\n`;
    if (args[0] === 'rev-parse' && args[1] === '--verify') return '0123456789abcdef0123456789abcdef01234567\n';
    if (args[0] === 'diff') return diff;
    if (args[0] === 'ls-files') return untracked.map((f) => `${f}\n`).join('');
    return undefined;
  });
}

/** A zero-context diff of a.ts with one hunk. */
function hunk(header: string, ...lines: string[]): string {
  return ['diff --git a/a.ts b/a.ts', '--- a/a.ts', '+++ b/a.ts', header, ...lines, ''].join('\n');
}

describe('parseAddedLines', () => {
  it('reads the + side of each zero-context hunk', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,0 +2,2 @@',
      '+one',
      '+two',
      '@@ -9 +11 @@',
      '-old',
      '+new',
      '@@ -20,3 +22,0 @@',
    ].join('\n');
    expect([...parseAddedLines(diff, '/repo').get('/repo/src/a.ts')!]).toEqual([2, 3, 11]);
  });
});

describe('editLines', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-lines-'));
    fs.writeFileSync(path.join(dir, 'a.ts'), ESCAPE + 'const keep = 1;\n');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reports an added line and not the committed one', () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), ESCAPE + 'const b = y as any;\nconst keep = 1;\n');
    repo(dir, hunk('@@ -1,0 +2 @@', '+const b = y as any;'));
    const edit = editLines(dir, [path.join(dir, 'a.ts')]);
    expect(edit.kind).toBe('known');
    if (edit.kind !== 'known') return;
    expect(onAddedLine(edit.byFile, path.join(dir, 'a.ts'), 2)).toBe(true);
    expect(onAddedLine(edit.byFile, path.join(dir, 'a.ts'), 1)).toBe(false);
  });

  it('leaves an untouched construct unjudged when another line changes', () => {
    fs.writeFileSync(path.join(dir, 'a.ts'), ESCAPE + 'const keep = 2;\n');
    repo(dir, hunk('@@ -2 +2 @@', '-const keep = 1;', '+const keep = 2;'));
    const edit = editLines(dir, [path.join(dir, 'a.ts')]);
    if (edit.kind !== 'known') throw new Error(edit.reason);
    expect(onAddedLine(edit.byFile, path.join(dir, 'a.ts'), 1)).toBe(false);
    expect(onAddedLine(edit.byFile, path.join(dir, 'a.ts'), 2)).toBe(true);
  });

  it('reads a file git does not track yet as added whole', () => {
    fs.writeFileSync(path.join(dir, 'new.ts'), ESCAPE);
    repo(dir, '', ['new.ts']);
    const edit = editLines(dir, [path.join(dir, 'new.ts')]);
    if (edit.kind !== 'known') throw new Error(edit.reason);
    expect(edit.byFile.get(path.join(dir, 'new.ts'))).toBe('whole');
  });

  it('says why when there is no git base', () => {
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-lines-nogit-'));
    try {
      const edit = editLines(bare, [path.join(bare, 'a.ts')]);
      expect(edit.kind).toBe('unavailable');
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe('edit-scoped rules outside an edit', () => {
  const editScoped = MIGRATED_RULES.filter((r) => r.judgesEdits).map((r) => r.id);

  it('has at least one edit-scoped rule', () => {
    expect(editScoped.length).toBeGreaterThan(0);
  });

  it('reports an edit-scoped rule as not applicable in a full audit, saying it judges edits', () => {
    const enabled = enabledPhaseRules(resolvePhaseThresholds({}), false);
    const coverage = deriveCoverage({
      rules: MIGRATED_RULES,
      findings: [],
      presentFormats: new Set(['typescript']),
      enabledRules: enabled,
    } as never);
    for (const id of editScoped) {
      const row = coverage.find((c) => c.ruleId === id)!;
      expect(row.state).toBe('notApplicable');
      expect(row.reason).toMatch(/judges the lines an edit adds/);
    }
  });

  it('runs edit-scoped rules when the edit is known', () => {
    const enabled = enabledPhaseRules(resolvePhaseThresholds({}), true);
    for (const id of editScoped) expect(enabled.has(id)).toBe(true);
  });
});
