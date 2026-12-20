/**
 * A bare `changed` (no paths) judges the files an edit creates. Its index
 * check compares mtimes of files that already have indexed functions, so a new
 * file, or one with no functions at baseline, was never seen: the run resolved
 * zero files and read as clean. Files git sees as new or changed since HEAD,
 * within the project's own scope, now count as changed when the index never
 * recorded them. Outside a git work tree that cannot be told, and the run says
 * so instead of passing.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

import { runAudit } from '../auditRunner.js';
import { CodeIndexDB } from '../codeIndexDB.js';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { fakeGit, resetGit } from '../../test/hermetic/git.js';

const scratchDirs: string[] = [];
const prevDataDir = process.env.CODE_AUDITOR_DATA_DIR;
const ESCAPE_LINE = 'export const x = (globalThis as any).y;\n';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

afterEach(async () => {
  CodeIndexDB.resetInstance();
  resetGit();
  process.env.CODE_AUDITOR_DATA_DIR = prevDataDir;
  await Promise.all(scratchDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** A project with src/old.ts indexed as the baseline. */
async function baselined(): Promise<{ dir: string; old: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-changed-new-'));
  scratchDirs.push(dir);
  await mkdir(join(dir, 'src'), { recursive: true });
  const old = join(dir, 'src', 'old.ts');
  await writeFile(old, 'export function greet(name: string): string { return name; }\n', 'utf-8');
  const dataDir = await mkdtemp(join(tmpdir(), 'ca-changed-new-data-'));
  scratchDirs.push(dataDir);
  process.env.CODE_AUDITOR_DATA_DIR = dataDir;
  CodeIndexDB.resetInstance();
  const idx = CodeIndexDB.getInstance(undefined, dir);
  await idx.initialize();
  await idx.detectChangedFunctions([old]);
  await idx.close();
  CodeIndexDB.resetInstance();
  return { dir, old };
}

/**
 * git as it answers in `dir` after an edit: `changedSinceHead` differ from
 * HEAD, `untracked` are new and not ignored.
 */
function gitAt(dir: string, changedSinceHead: string[], untracked: string[], lastLine: { file?: string; line: number } = { line: 1 }): void {
  const rel = (f: string) => relative(dir, f);
  fakeGit(({ args }) => {
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') return `${dir}\n`;
    if (args[0] === 'rev-parse') return 'a'.repeat(40) + '\n';
    if (args[0] === 'diff' && args.includes('--name-only')) return changedSinceHead.map(rel).join('\n');
    if (args[0] === 'diff') return changedSinceHead.map((f) => addedDiff(rel(f), f === lastLine.file ? lastLine.line : 1)).join('');
    // Only "untracked, not ignored": discovery's own ignored-files and tracked-file queries answer empty.
    if (args[0] === 'ls-files' && !args.includes('--ignored') && !args.includes('--cached')) return untracked.map(rel).join('\n');
    if (args[0] === 'ls-files') return '';
    return '';
  });
}

/** A `git diff -U0` that adds line `line` of `rel`. */
function addedDiff(rel: string, line: number): string {
  return `diff --git a/${rel} b/${rel}\n--- a/${rel}\n+++ b/${rel}\n@@ -${line - 1},0 +${line} @@\n+added\n`;
}

/** The type-escape lines a bare `changed` reports per file (relative path). */
async function bareChanged(dir: string): Promise<{ lines: string[]; kinds: string[] }> {
  const result = await runAudit({ projectRoot: dir, scope: 'changed', writeToLedger: false });
  const lines = Object.values(result.analyzerResults ?? {}).flatMap((r) => r?.violations ?? [])
    .filter((v) => v.rule === 'type-escape').map((v) => `${relative(dir, v.file)}:${v.line}`);
  return { lines, kinds: (result.metadata?.diagnostics ?? []).map((d) => d.kind) };
}

describe('a bare `changed` judges files the edit created', () => {
  it('judges a new untracked file', async () => {
    const { dir } = await baselined();
    const fresh = join(dir, 'src', 'new.ts');
    await writeFile(fresh, ESCAPE_LINE, 'utf-8');
    gitAt(dir, [], [fresh]);
    expect((await bareChanged(dir)).lines).toEqual(['src/new.ts:1']);
  });

  it('judges a file that was empty at baseline and has content now', async () => {
    const { dir } = await baselined();
    const empty = join(dir, 'src', 'empty.ts');
    await writeFile(empty, ESCAPE_LINE, 'utf-8');
    // Committed empty, so git reports it changed since HEAD; the index holds no functions for it.
    gitAt(dir, [empty], []);
    const { lines } = await bareChanged(dir);
    expect(lines).toEqual(['src/empty.ts:1']);
  });

  it('still judges an edit to an indexed file', async () => {
    const { dir, old } = await baselined();
    // A later mtime than the baseline's, as an edit leaves.
    await new Promise((r) => setTimeout(r, 5));
    await writeFile(old, `export function greet(name: string): string { return name; }\n${ESCAPE_LINE}`, 'utf-8');
    gitAt(dir, [old], [], { file: old, line: 2 });
    const { lines } = await bareChanged(dir);
    expect(lines).toEqual(['src/old.ts:2']);
  });

  it('leaves out a new file the project excludes', async () => {
    const { dir } = await baselined();
    await mkdir(join(dir, 'node_modules', 'pkg'), { recursive: true });
    const vendored = join(dir, 'node_modules', 'pkg', 'index.ts');
    await writeFile(vendored, ESCAPE_LINE, 'utf-8');
    gitAt(dir, [], [vendored]);
    expect((await bareChanged(dir)).lines).toEqual([]);
  });

  it('says new files are not judged outside a git work tree', async () => {
    const { dir } = await baselined();
    await writeFile(join(dir, 'src', 'new.ts'), ESCAPE_LINE, 'utf-8');
    // Default hermetic git: every call fails as outside a repository.
    const { lines, kinds } = await bareChanged(dir);
    expect(lines).toEqual([]);
    expect(kinds).toContain('new-files-unknown');
  });
});
