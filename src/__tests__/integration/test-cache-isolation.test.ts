/**
 * A test run keeps its project indexes in the per-run temp cache that
 * test/hermetic/setup.ts points at (in memory), never in the user's real cache.
 */
import { describe, it, expect } from 'vitest';
import { tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import { resolvePersistedIndexPath } from '../../dataPaths.js';

describe('test cache isolation', () => {
  it('a test run resolves project indexes inside a per-run temp cache', () => {
    const index = realpathSync.native(tmpdir()) + '/';
    const resolved = resolvePersistedIndexPath(process.cwd());
    expect(process.env.CODE_AUDITOR_DATA_DIR).toBeUndefined();
    expect(realpathSync.native(process.env.XDG_CACHE_HOME ?? '/') + '/').toMatch(new RegExp('^' + index.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + 'ca-test-cache-'));
    expect(resolved.startsWith(process.env.XDG_CACHE_HOME ?? '\0')).toBe(true);
  });
});
