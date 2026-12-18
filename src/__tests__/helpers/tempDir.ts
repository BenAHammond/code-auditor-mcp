/**
 * A temporary directory that is removed when the current test finishes, so
 * repeated suite runs leave nothing behind in the system temp dir.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

/**
 * Create a temp directory for the running test and remove it when the test ends.
 * Must be called inside a test; for `beforeAll` fixtures pair `mkdtempSync` with
 * an `afterAll` removal instead.
 * @param prefix - The directory name prefix (e.g. `ca-manifest-`).
 * @returns The directory's path.
 */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
