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
import { execFileSync } from 'node:child_process';
import { open } from 'node:fs/promises';
import { relative } from 'node:path';

/** The marker line, exactly as the convention defines it. */
export const GENERATED_MARKER = /^\/\/ Code generated .* DO NOT EDIT\.$/;

/** How much of a file is read to find the header. */
const HEADER_BYTES = 8 * 1024;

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
    out = execFileSync('git', ['-C', root, 'check-attr', '-z', '--stdin', 'linguist-generated'], {
      input: [...relativeOf.keys()].join('\0') + '\0',
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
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
 * @returns The hand-written and the generated files.
 */
export async function partitionGenerated(files: readonly string[], root?: string): Promise<{ source: string[]; generated: string[] }> {
  const source: string[] = [];
  const generated: string[] = [];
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
        isGenerated = declaresGenerated(buf.subarray(0, bytesRead).toString('utf-8'));
      } finally {
        await fh.close();
      }
    } catch {
      // unreadable: left to discovery's accounting
    }
    (isGenerated ? generated : source).push(file);
  }
  return { source, generated };
}
