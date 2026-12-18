/**
 * The lines an edit adds: what an edit-scoped rule judges in a `changed` audit.
 *
 * An edit is the working tree measured against a base commit — `HEAD` for an
 * agent's uncommitted edit, the scope's ref for a `git:<ref>` audit. A tracked
 * file's added lines are the `+` side of `git diff -U0 <base>`; a file git does
 * not track yet is added whole. Outside a git work tree there is no base, and
 * the answer says so rather than reading every line as added.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/** A file's added lines; `'whole'` when the file is new to git. */
export type AddedLines = ReadonlySet<number> | 'whole';

/** The edit's added lines per absolute file path, or why there are none to judge. */
export type EditLines =
  | { readonly kind: 'known'; readonly base: string; readonly byFile: ReadonlyMap<string, AddedLines> }
  | { readonly kind: 'unavailable'; readonly reason: string };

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
  return execFileSync('git', args as string[], { cwd, stdio: 'pipe', encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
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
  const byFile = new Map<string, AddedLines>();
  for (const file of files) {
    // git names files by their real path; the audit by the path it was given
    // (they differ under a symlinked directory such as macOS's /var).
    const real = realPath(file);
    byFile.set(path.resolve(file), untracked.has(real) ? 'whole' : added.get(real) ?? new Set<number>());
  }
  return { kind: 'known', base: from, byFile };
}

/**
 * Whether a finding sits on a line the edit added.
 *
 * @param lines - The edit's added lines, from {@link editLines}.
 * @param file - The finding's file (absolute).
 * @param line - The finding's line; a finding without one is not on an added line.
 * @returns True when the edit added that line.
 */
export function onAddedLine(lines: ReadonlyMap<string, AddedLines>, file: string, line: number | undefined): boolean {
  const added = lines.get(path.resolve(file));
  if (added === undefined || line === undefined) return false;
  return added === 'whole' || added.has(line);
}
