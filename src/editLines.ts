/**
 * The lines an edit adds: what an edit-scoped rule judges in a `changed` audit.
 *
 * An edit is the working tree measured against a base commit — `HEAD` for an
 * agent's uncommitted edit, the scope's ref for a `git:<ref>` audit. A tracked
 * file's added lines are the `+` side of `git diff -U0 <base>`; a file git does
 * not track yet is added whole. Outside a git work tree there is no base, and
 * the answer says so rather than reading every line as added.
 */
import { runGit } from './git.js';
import fs from 'node:fs';
import path from 'node:path';

import type { AddedLines, EditLines, FileDiff } from './facts/edits.js';



/** git's well-known empty tree: the base of a repository with no commit yet. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/** A file's real path; a file the edit deleted keeps its real directory. */
function realPath(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    try {
      return path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
    } catch {
      return path.resolve(file);
    }
  }
}

function git(args: readonly string[], cwd: string): string {
  return runGit(args, { cwd });
}

/**
 * Read the added lines out of a zero-context unified diff.
 *
 * @param diff - Output of `git diff -U0`.
 * @param topLevel - The repository's top-level directory, which diff paths are relative to.
 * @returns Added line numbers per absolute file path.
 */
export function parseAddedLines(diff: string, topLevel: string): Map<string, Set<number>> {
  const byFile = new Map<string, Set<number>>();
  let current: Set<number> | undefined;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      const target = line.slice(4);
      current = target === '/dev/null' ? undefined : new Set<number>();
      if (current) byFile.set(path.resolve(topLevel, target.replace(/^b\//, '')), current);
      continue;
    }
    const hunk = current ? HUNK_HEADER.exec(line) : null;
    if (!hunk || !current) continue;
    const start = Number(hunk[1]);
    const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
    for (let n = start; n < start + count; n++) current.add(n);
  }
  return byFile;
}

/**
 * The lines an edit adds to each of `files`, measured against `base`.
 *
 * @param projectRoot - Directory the audit runs in.
 * @param files - Absolute paths of the files the audit judges.
 * @param base - The commit the edit is measured from; `HEAD` when omitted.
 * @returns Each file's added lines (a tracked file the edit leaves alone has none),
 *   or `unavailable` with the reason when there is no git base to measure from.
 */
export function editLines(projectRoot: string, files: readonly string[], base?: string): EditLines {
  const cwd = path.resolve(projectRoot);
  let topLevel: string;
  try {
    topLevel = git(['rev-parse', '--show-toplevel'], cwd).trim();
  } catch {
    return { kind: 'unavailable', reason: `"${cwd}" is not a git work tree, so an edit has no base commit to be measured from` };
  }
  let from = base ?? 'HEAD';
  if (!base) {
    try {
      git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd);
    } catch {
      from = EMPTY_TREE;
    }
  }
  let added: Map<string, Set<number>>;
  let untracked: Set<string>;
  try {
    added = parseAddedLines(git(['diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', '--end-of-options', from, '--', ...files], cwd), topLevel);
    untracked = new Set(
      git(['ls-files', '--others', '--exclude-standard', '--full-name', '--', ...files], cwd)
        .split('\n').filter(Boolean).map((p) => path.resolve(topLevel, p)),
    );
  } catch (err) {
    return { kind: 'unavailable', reason: `git could not measure the edit against ${from}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` };
  }
  const byFile: Record<string, AddedLines> = {};
  for (const file of files) {
    // git names files by their real path; the audit by the path it was given
    // (they differ under a symlinked directory such as macOS's /var).
    const real = realPath(file);
    byFile[path.resolve(file)] = untracked.has(real) ? 'whole' : [...(added.get(real) ?? [])].sort((a, b) => a - b);
  }
  return { kind: 'known', base: from, byFile };
}

/**
 * The files git sees as new or changed in the work tree: changed since HEAD
 * (deletions left out) or untracked and not ignored. A bare `changed` adds the
 * ones the code index never recorded, which its own mtime check cannot see.
 *
 * @param projectRoot - The project root; git runs there and paths resolve against it.
 * @returns Absolute paths, or null outside a git work tree (new files then cannot be told apart).
 */
export function workTreeChangedFiles(projectRoot: string): string[] | null {
  const cwd = path.resolve(projectRoot);
  try {
    git(['rev-parse', '--show-toplevel'], cwd);
  } catch {
    return null;
  }
  let changed = '';
  try {
    git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd);
    changed = git(['diff', '--name-only', '--relative', '--no-renames', '--diff-filter=d', 'HEAD', '--', '.'], cwd);
  } catch {
    // No commit yet: every file is untracked, which ls-files reports below.
  }
  try {
    const untracked = git(['ls-files', '--others', '--exclude-standard', '--', '.'], cwd);
    return [...new Set([...changed.split('\n'), ...untracked.split('\n')].filter(Boolean).map((p) => path.resolve(cwd, p)))];
  } catch {
    return null;
  }
}

/**
 * Whether a finding sits on a line the edit added.
 *
 * @param lines - The edit's added lines, from {@link editLines}.
 * @param file - The finding's file (absolute).
 * @param line - The finding's line; a finding without one is not on an added line.
 * @returns True when the edit added that line.
 */
export function onAddedLine(lines: Readonly<Record<string, AddedLines>>, file: string, line: number | undefined): boolean {
  const added = Object.hasOwn(lines, path.resolve(file)) ? lines[path.resolve(file)] : undefined;
  if (added === undefined || line === undefined) return false;
  return added === 'whole' || added.includes(line);
}



const HUNK_SIDES = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Read both sides of a zero-context unified diff, with each line's text.
 *
 * @param diff - Output of `git diff -U0`.
 * @param topLevel - The repository's top-level directory, which diff paths are relative to.
 * @returns One entry per file the diff touches, keyed by absolute path (the
 *   old path for a deleted file).
 */
export function parseDiffSides(diff: string, topLevel: string): Map<string, FileDiff> {
  const byFile = new Map<string, FileDiff>();
  let oldPath: string | undefined;
  let fromNothing = false;
  let current: FileDiff | undefined;
  let oldLine = 0;
  let newLine = 0;
  const open = (rel: string): FileDiff => {
    const file = path.resolve(topLevel, rel);
    const entry = byFile.get(file) ?? { file, removed: [], added: [] };
    byFile.set(file, entry);
    return entry;
  };
  for (const line of diff.split('\n')) {
    if (line.startsWith('--- ')) {
      fromNothing = line.slice(4) === '/dev/null';
      oldPath = fromNothing ? undefined : line.slice(4).replace(/^a\//, '');
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4);
      const rel = target === '/dev/null' ? oldPath : target.replace(/^b\//, '');
      current = rel ? open(rel) : undefined;
      if (current && target === '/dev/null') current.deleted = true;
      else if (current && fromNothing) current.created = true;
      continue;
    }
    const hunk = HUNK_SIDES.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('-')) current.removed.push({ line: oldLine++, text: line.slice(1) });
    else if (line.startsWith('+')) current.added.push({ line: newLine++, text: line.slice(1) });
  }
  return byFile;
}

/**
 * Both sides of every file an edit changes, sorted into named groups by
 * predicate, across the whole work tree, measured against `base` with one
 * `git diff` (the hook's latency budget). A file the audit does not judge (a
 * test excluded by config) is still part of the edit: a rule that reads it as
 * evidence reports on files the audit does judge. A group listed in
 * `removalsOnly` keeps only what the edit removed: no text after the edit is
 * read and no new file joins it, since a new file removes nothing.
 *
 * @param projectRoot - Directory the audit runs in.
 * @param groups - Each group's predicate over absolute paths; a file may join several.
 * @param base - The commit the edit is measured from; `HEAD` when omitted.
 * @param removalsOnly - The groups that keep removed lines only.
 * @returns Each group's diffs; every group empty outside a git work tree.
 * @throws When git cannot diff the work tree against `base`.
 */
export function editedFileDiffs<K extends string>(
  projectRoot: string, groups: Readonly<Record<K, (file: string) => boolean>>, base?: string, removalsOnly: readonly NoInfer<K>[] = [],
): Record<K, FileDiff[]> {
  const names = Object.keys(groups) as K[];
  const out = Object.fromEntries(names.map((k) => [k, [] as FileDiff[]])) as Record<K, FileDiff[]>;
  const cwd = path.resolve(projectRoot);
  let topLevel: string;
  try {
    topLevel = git(['rev-parse', '--show-toplevel'], cwd).trim();
  } catch {
    return out; // not a git work tree: there is no edit
  }
  const diff = git(['diff', '-U0', '--no-color', '--no-ext-diff', '--no-renames', '--end-of-options', base ?? 'HEAD', '--', '.'], cwd);
  const tracked = [...parseDiffSides(diff, topLevel).values()];
  const withText = new Map<string, FileDiff>();
  const textOf = (d: FileDiff): FileDiff => {
    if (!withText.has(d.file)) withText.set(d.file, d.deleted ? { ...d, after: '' } : { ...d, ...textAfterEdit(d.file) });
    return withText.get(d.file) as FileDiff;
  };
  // A file the edit creates is not in `git diff`: every line of it is added.
  // (A test moved into a new file lands here; without it the move reads as a removal.)
  const seen = new Set(tracked.map((d) => d.file));
  const textGroups = names.filter((k) => !removalsOnly.includes(k));
  const untracked = textGroups.length > 0 ? untrackedFileDiffs(cwd).filter((d) => !seen.has(d.file)) : [];
  for (const k of names) {
    const keep = groups[k];
    if (removalsOnly.includes(k)) {
      out[k] = tracked.filter((d) => keep(d.file) && d.removed.length > 0).map((d) => ({ file: d.file, removed: d.removed, added: [], deleted: d.deleted }));
    } else {
      out[k] = [...tracked.filter((d) => keep(d.file)).map(textOf), ...untracked.filter((d) => keep(d.file))];
    }
  }
  return out;
}

/**
 * A file's current text: '' when it is gone (the edit removed it or a path
 * segment is no longer a directory), and '' with the reason when it is there
 * but cannot be read.
 *
 * @param file - The absolute path.
 * @returns The text after the edit, and why it could not be read.
 */
function textAfterEdit(file: string): Pick<FileDiff, 'after' | 'unreadable'> {
  try {
    return { after: fs.readFileSync(file, 'utf8') };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { after: '' };
    return { after: '', unreadable: code ?? (err as Error).message };
  }
}

/**
 * Every file the edit deletes, measured against `base` (default HEAD).
 *
 * @param projectRoot - The directory git runs in.
 * @param base - The ref the edit is measured against.
 * @returns The deleted files (absolute); none outside a git work tree.
 * @throws When git cannot diff the work tree against `base`.
 */
export function deletedFiles(projectRoot: string, base?: string): string[] {
  const cwd = path.resolve(projectRoot);
  let topLevel: string;
  try {
    topLevel = git(['rev-parse', '--show-toplevel'], cwd).trim();
  } catch {
    return []; // not a git work tree: there is no edit
  }
  const listed = git(['diff', '--name-only', '--diff-filter=D', '--no-renames', '--end-of-options', base ?? 'HEAD', '--', '.'], cwd);
  return listed.split('\n').filter(Boolean).map((rel) => path.resolve(topLevel, rel));
}

/**
 * Untracked, not-ignored files under `cwd`, each as a diff that adds every line.
 * @param cwd - The directory git runs in.
 * @returns One all-added diff per readable untracked file; none when git cannot list them.
 */
function untrackedFileDiffs(cwd: string): FileDiff[] {
  let listed: string;
  try {
    listed = git(['ls-files', '--others', '--exclude-standard', '--', '.'], cwd);
  } catch {
    return [];
  }
  return listed.split('\n').filter(Boolean).flatMap((rel): FileDiff[] => {
    const file = path.resolve(cwd, rel);
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      // Gone since git listed it, or an untracked directory (a nested repo):
      // nothing the edit added to read. Any other failure is not "no lines".
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EISDIR') return [];
      return [{ file, removed: [], added: [], after: '', created: true, unreadable: code ?? (err as Error).message }];
    }
    const lines = text.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return [{ file, removed: [], added: lines.map((t, i) => ({ line: i + 1, text: t })), after: text, created: true }];
  });
}
