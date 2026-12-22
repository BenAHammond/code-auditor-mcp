/**
 * Generated source — files that declare, in their own header, that a tool
 * wrote them.
 *
 * The marker is Go's documented convention (https://go.dev/s/generatedcode):
 * a line `// Code generated <anything> DO NOT EDIT.` before the first
 * non-comment, non-blank text. protoc, sqlc, stringer, mockgen, oapi-codegen
 * and many TypeScript generators emit it, and GitHub's linguist honours it.
 * Findings in such a file cannot be acted on — the next regeneration replaces
 * any fix — so `excludeGenerated` (default true) leaves them out of the audit
 * and file accounting names each one.
 *
 * A repository can also declare it, for any file, with GitHub Linguist's
 * `linguist-generated` attribute in `.gitattributes`. Linguist's rule
 * (lazy_blob.rb `generated?`): a specified attribute decides outright —
 * generated unless its value is `false` or it is unset (`-linguist-generated`)
 * — and only an unspecified one falls back to the file's header. git itself
 * resolves the attribute (`git check-attr`), so nested files, macros and
 * precedence are git's, not a replica of them.
 */
import { runGit } from '../git.js';
import { open } from 'node:fs/promises';
import { relative } from 'node:path';

/** The marker line, exactly as the convention defines it. */
export const GENERATED_MARKER = /^\/\/ Code generated .* DO NOT EDIT\.$/;

/** How much of a file is read to find the header. */
const HEADER_BYTES = 8 * 1024;

/** Words a header uses to say a tool wrote the file, in any comment style
 *  (`generated using openapi-typescript-codegen -- do not edit`). Not a
 *  marker: a file that only says this is still audited; the audit names it
 *  and says how to declare it (see {@link claimsGenerated}). */
const GENERATED_CLAIM = /\b(?:auto-?generated|generated\s+(?:by|using|from|with)|do\s+not\s+edit|don'?t\s+edit)\b/i;

/**
 * Whether a file's leading comments say a tool wrote it, in words the
 * convention's marker does not recognise. Only the comment lines before the
 * first code line are read (`//`, `#`, and block comments).
 *
 * @param text - The file's text, or its first few KB.
 * @returns true when a leading comment says the file is generated or not to be edited.
 */
export function claimsGenerated(text: string): boolean {
  let inBlock = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '') continue;
    const isComment = inBlock || line.startsWith('//') || line.startsWith('#') || line.startsWith('/*');
    if (!isComment) return false;
    if (GENERATED_CLAIM.test(line)) return true;
    if (line.startsWith('/*') || inBlock) inBlock = !line.includes('*/');
  }
  return false;
}

/**
 * Whether a file's leading comment block carries the generated marker.
 *
 * @param text - The file's text, or its first few KB.
 * @returns true when a marker line appears before the first non-comment,
 *   non-blank line.
 */
export function declaresGenerated(text: string): boolean {
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.trim() === '') continue;
    if (!line.startsWith('//')) return false;
    if (GENERATED_MARKER.test(line)) return true;
  }
  return false;
}

/**
 * Linguist's verdict for one `git check-attr` value: `true` generated, `false`
 * hand-written, `undefined` when the attribute is unspecified (the header
 * decides).
 *
 * @param value - The value git reports: `set`, `unset`, `unspecified`, or the
 *   attribute's literal value.
 * @returns The verdict, or `undefined` for none.
 */
export function linguistVerdict(value: string): boolean | undefined {
  if (value === 'unspecified') return undefined;
  return value !== 'unset' && value !== 'false';
}

/**
 * The `linguist-generated` verdict git resolves for each file. Outside a git
 * checkout, without git, or for a path git refuses, every file is unspecified:
 * the attribute is the repository's to declare, and none was readable.
 *
 * @param root - The project root (inside the repository, at any depth).
 * @param files - Absolute paths.
 * @returns The specified verdicts, keyed by path; an absent path is unspecified.
 */
export function declaredGenerated(root: string, files: readonly string[]): Map<string, boolean> {
  const verdicts = new Map<string, boolean>();
  if (files.length === 0) return verdicts;
  // Paths relative to the root git runs in: an absolute path reached through a
  // symlink (macOS /tmp → /private/tmp) reads to git as outside the repository.
  const relativeOf = new Map(files.map((f) => [relative(root, f), f]));
  let out: string;
  try {
    out = runGit(['-C', root, 'check-attr', '-z', '--stdin', 'linguist-generated'], {
      cwd: root,
      input: [...relativeOf.keys()].join('\0') + '\0',
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    return verdicts;
  }
  // `path\0attribute\0value\0` triples, in input order.
  const parts = out.split('\0');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const verdict = linguistVerdict(parts[i + 2]);
    const file = relativeOf.get(parts[i]);
    if (verdict !== undefined && file !== undefined) verdicts.set(file, verdict);
  }
  return verdicts;
}

/**
 * Split files into hand-written and generated, preserving order. A file's
 * `linguist-generated` attribute decides when the repository specifies one;
 * otherwise its header does. An unreadable file counts as hand-written
 * (discovery's accounting reports it).
 *
 * @param files Absolute paths to classify.
 * @param root The project root, for reading `.gitattributes` through git;
 *   omitted, headers alone decide.
 * @returns The hand-written and the generated files, and, of the hand-written,
 *   those whose header says it is generated in words no marker recognises
 *   (`undeclared`: audited, and named so the repository can declare them).
 */
export async function partitionGenerated(files: readonly string[], root?: string): Promise<{ source: string[]; generated: string[]; undeclared: string[] }> {
  const source: string[] = [];
  const generated: string[] = [];
  const undeclared: string[] = [];
  const declared = root ? declaredGenerated(root, files) : new Map<string, boolean>();
  for (const file of files) {
    const attribute = declared.get(file);
    if (attribute !== undefined) {
      (attribute ? generated : source).push(file);
      continue;
    }
    let isGenerated = false;
    try {
      const fh = await open(file, 'r');
      try {
        const buf = Buffer.alloc(HEADER_BYTES);
        const { bytesRead } = await fh.read(buf, 0, HEADER_BYTES, 0);
        const header = buf.subarray(0, bytesRead).toString('utf-8');
        isGenerated = declaresGenerated(header);
        if (!isGenerated && claimsGenerated(header)) undeclared.push(file);
      } finally {
        await fh.close();
      }
    } catch {
      // unreadable: left to discovery's accounting
    }
    (isGenerated ? generated : source).push(file);
  }
  return { source, generated, undeclared };
}

/**
 * The `.gitattributes` lines that would declare these files generated: one
 * `<dir>/** linguist-generated` per directory holding several of them, else
 * the file's own path.
 *
 * @param relativePaths - Project-relative paths of files that claim to be generated.
 * @returns The lines, in path order.
 */
export function gitattributesLines(relativePaths: readonly string[]): string[] {
  const byDir = new Map<string, string[]>();
  for (const p of [...relativePaths].sort()) {
    const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
    byDir.set(dir, [...(byDir.get(dir) ?? []), p]);
  }
  return [...byDir.entries()].flatMap(([dir, paths]) =>
    paths.length > 1 && dir ? [`${dir}/** linguist-generated`] : paths.map((p) => `${p} linguist-generated`));
}

/** The `.gitattributes` line among `lines` that declares `relativePath`. */
function lineDeclaring(relativePath: string, lines: readonly string[]): string {
  return lines.find((l) => {
    const pattern = l.slice(0, -' linguist-generated'.length);
    return pattern === relativePath || (pattern.endsWith('/**') && relativePath.startsWith(pattern.slice(0, -2)));
  }) ?? `${relativePath} linguist-generated`;
}

/**
 * The rules that report once per repeated item, and what each one counts. In a
 * file whose header says a tool generated it, every such finding has the same
 * single remedy (the generator, or declaring the file), so they are reported
 * once per file.
 */
const COLLAPSED_IN_CLAIMED_GENERATED: Readonly<Record<string, string>> = {
  'duplicate-string-literal': 'repeated string literals',
  'dry/structural-similarity': 'structurally similar blocks',
};

/**
 * Folds the per-item duplication findings of each file whose header says a
 * tool generated it into one finding per file and rule: the first one, with a
 * message giving how many there are. Every other rule's findings, security
 * included, stay one per site. The file stays analyzed; only an authority
 * (the Go marker, `.gitattributes`) leaves it out.
 *
 * @param violations - The findings, changed in place (folded ones removed).
 * @param undeclared - Absolute paths of the files that claim to be generated.
 */
export function collapseClaimedGenerated(
  violations: { file: string; rule: string; line?: number; message: string }[],
  undeclared: readonly string[],
): void {
  if (undeclared.length === 0) return;
  const claimed = new Set(undeclared);
  const groups = new Map<string, (typeof violations)[number][]>();
  for (const v of violations) {
    if (!claimed.has(v.file) || !(v.rule in COLLAPSED_IN_CLAIMED_GENERATED)) continue;
    const key = `${v.file}\u0000${v.rule}`;
    groups.set(key, [...(groups.get(key) ?? []), v]);
  }
  const folded = new Set<object>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const [first, ...rest] = [...group].sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
    first.message = `${group.length} ${COLLAPSED_IN_CLAIMED_GENERATED[first.rule]} in this file, which says a tool generates it; ` +
      `they are reported here once, at the first (line ${first.line}): ${first.message}`;
    for (const v of rest) folded.add(v);
  }
  if (folded.size === 0) return;
  const kept = violations.filter((v) => !folded.has(v));
  violations.splice(0, violations.length, ...kept);
}

/**
 * Tells each finding in a file whose header says a tool generated it, without
 * a marker the audit recognises, not to edit that file: the finding is still
 * reported (the marker and `linguist-generated` decide), but the agent acting on
 * it learns to change the generator or declare the file.
 *
 * @param violations - The findings, changed in place.
 * @param undeclared - Absolute paths of the files that claim to be generated.
 * @param root - The project root the `.gitattributes` lines are relative to.
 */
export function noteUndeclaredGenerated(
  violations: Iterable<{ file: string; suggestion?: string }>,
  undeclared: readonly string[],
  root: string,
): void {
  if (undeclared.length === 0) return;
  const claimed = new Set(undeclared);
  const lines = gitattributesLines(undeclared.map((f) => relative(root, f)));
  for (const v of violations) {
    if (!claimed.has(v.file)) continue;
    const note = 'This file\'s header says a tool generates it, so do not edit it: change the generator or its input instead, ' +
      `or declare the file generated (\`${lineDeclaring(relative(root, v.file), lines)}\` in .gitattributes) and the audit leaves its findings out.`;
    v.suggestion = v.suggestion ? `${note} ${v.suggestion}` : note;
  }
}
