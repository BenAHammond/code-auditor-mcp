/**
 * Likely build output — a hint, never an exclusion.
 *
 * Only `excludePaths` decides what is audited. When a discovered file still
 * looks like minified bundler output (a committed `static/` export, a vendored
 * `.min.js`), the audit says so in the coverage panel and points at
 * `excludePaths`; the file is analyzed exactly as before.
 */
import { open, stat } from 'node:fs/promises';

/** Files smaller than this are never called minified: too little text to judge. */
export const MIN_BYTES = 4096;
/** How much of a file is read to judge it. */
export const SAMPLE_BYTES = 64 * 1024;
/** Mean line length (chars) above which text reads as minified. Hand-written
 *  code, even long-lined, averages well under 100; minifiers emit one line per
 *  bundle or per few KB. */
export const MEAN_LINE_THRESHOLD = 500;

/**
 * Whether a text sample reads as minified: long enough to judge and a mean
 * line length above {@link MEAN_LINE_THRESHOLD}.
 *
 * @param sample - The file's text (or its first {@link SAMPLE_BYTES}).
 * @returns true when the sample looks like minified build output.
 */
export function looksMinified(sample: string): boolean {
  if (sample.length < MIN_BYTES) return false;
  const lines = sample.split('\n').length;
  return sample.length / lines > MEAN_LINE_THRESHOLD;
}

/**
 * The discovered files that look minified, in input order. Reads at most
 * {@link SAMPLE_BYTES} of each file over {@link MIN_BYTES}; an unreadable file
 * is skipped (discovery already accounts for it).
 *
 * @param files - Absolute paths of the files the audit analyzes.
 * @returns The subset that looks like minified build output.
 */
export async function findLikelyBuildOutput(files: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const file of files) {
    try {
      const { size } = await stat(file);
      if (size < MIN_BYTES) continue;
      const fh = await open(file, 'r');
      try {
        const buf = Buffer.alloc(Math.min(size, SAMPLE_BYTES));
        await fh.read(buf, 0, buf.length, 0);
        if (looksMinified(buf.toString('utf-8'))) out.push(file);
      } finally {
        await fh.close();
      }
    } catch {
      // unreadable: discovery's accounting already reports it
    }
  }
  return out;
}
