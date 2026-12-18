/**
 * Vitest setup: every test runs against the overlay filesystem (overlayFs.ts),
 * so a test can read repo files but every write, temp dir and delete stays in
 * memory. `os.tmpdir()` points into the in-memory volume.
 *
 * Code loaded outside Vite's module graph (externalized node_modules, native
 * addons, subprocesses) still sees the real disk; tests must not rely on those
 * for writes — see hermetic-guard.spec.ts.
 */
import { vi } from 'vitest';
import { createOverlayFs, VIRTUAL_TMP } from './overlayFs.js';

const shared = vi.hoisted(() => ({ fs: undefined as Record<string, unknown> | undefined, dbs: new Map<string, unknown>() }));

async function overlay(): Promise<Record<string, unknown>> {
  if (!shared.fs) {
    const real = await vi.importActual<typeof import('node:fs')>('node:fs');
    shared.fs = createOverlayFs(real);
  }
  return shared.fs;
}

vi.mock('node:fs', async () => {
  const fs = await overlay();
  return { ...fs, default: fs };
});
vi.mock('fs', async () => {
  const fs = await overlay();
  return { ...fs, default: fs };
});
vi.mock('node:fs/promises', async () => {
  const fs = await overlay();
  const p = fs.promises as Record<string, unknown>;
  return { ...p, default: p };
});
vi.mock('fs/promises', async () => {
  const fs = await overlay();
  const p = fs.promises as Record<string, unknown>;
  return { ...p, default: p };
});
vi.mock('node:os', async () => {
  const real = await vi.importActual<typeof import('node:os')>('node:os');
  const os = { ...real, tmpdir: () => VIRTUAL_TMP };
  return { ...os, default: os };
});
vi.mock('os', async () => {
  const real = await vi.importActual<typeof import('node:os')>('node:os');
  const os = { ...real, tmpdir: () => VIRTUAL_TMP };
  return { ...os, default: os };
});

// SQLite writes from native code, which the overlay cannot intercept: every
// database path opens one shared in-memory database instead. A reopen of the
// same path sees the same data (as on disk), and close() keeps it alive.
vi.mock('../../src/sqlite/driver.js', async () => {
  const real = await vi.importActual<typeof import('../../src/sqlite/driver.js')>('../../src/sqlite/driver.js');
  const byPath = shared.dbs as Map<string, import('../../src/sqlite/types.js').SqliteDatabase>;
  const openSqlite: typeof real.openSqlite = (dbPath, opts) => {
    if (dbPath === ':memory:') return real.openSqlite(dbPath, opts);
    let db = byPath.get(dbPath);
    if (!db) {
      db = real.openSqlite(':memory:', opts);
      byPath.set(dbPath, db);
    }
    return new Proxy(db, { get: (target, key) => (key === 'close' ? () => undefined : Reflect.get(target, key, target)) });
  };
  return { ...real, openSqlite };
});
