/**
 * Vitest global setup: every test run (and every CLI subprocess a test spawns)
 * keeps its project indexes in a per-run temp cache, removed on teardown, so a
 * test run never writes into the user's real cache. A test that sets its own
 * XDG_CACHE_HOME or CODE_AUDITOR_DATA_DIR still wins for itself.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Point XDG_CACHE_HOME at a fresh temp dir; the returned teardown removes it. */
export default function setup(): () => void {
  const dir = mkdtempSync(join(tmpdir(), 'ca-test-cache-'));
  const previous = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = dir;
  return () => {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
    rmSync(dir, { recursive: true, force: true });
  };
}
