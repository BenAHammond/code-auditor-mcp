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
 */
import { open } from 'node:fs/promises';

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
 * Split files into hand-written and generated, preserving order. An unreadable
 * file counts as hand-written (discovery's accounting reports it).
 *
 * @param files Absolute paths to classify.
 * @returns The hand-written and the generated files.
 */
export async function partitionGenerated(files: readonly string[]): Promise<{ source: string[]; generated: string[] }> {
  const source: string[] = [];
  const generated: string[] = [];
  for (const file of files) {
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
