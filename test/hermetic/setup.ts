/**
 * Vitest setup: every test runs against the overlay filesystem (overlayFs.ts),
 * so a test can read repo files but every write, temp dir and delete stays in
 * memory. `os.tmpdir()` points into the in-memory volume.
 *
 * Code loaded outside Vite's module graph (externalized node_modules, native
 * addons, subprocesses) still sees the real disk; tests must not rely on those
 * for writes — see hermetic-guard.spec.ts.
 */
import { vi, afterEach } from 'vitest';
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
    return new Proxy(db, {
      get: (target, key) => {
        if (key === 'close') return () => undefined;
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  return { ...real, openSqlite };
});

// No subprocesses: a child process sees the real disk, not the overlay. Run the
// CLI with test/hermetic/cli.ts; mock git with test/hermetic/git.ts.
const refusingChildProcess = vi.hoisted(() => async () => {
  const real = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  const refuse = (name: string) => (cmd: unknown, args?: unknown) => {
    const line = [cmd, ...(Array.isArray(args) ? args : [])].map(String).join(' ');
    throw new Error(`hermetic test: ${name}(${line}) — subprocesses are not allowed in tests (see test/hermetic/)`);
  };
  const cp = { ...real };
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    (cp as Record<string, unknown>)[name] = refuse(name);
  }
  return { ...cp, default: cp };
});
vi.mock('node:child_process', refusingChildProcess);
vi.mock('child_process', refusingChildProcess);

// No network: only loopback is reachable.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error(`hermetic test: fetch(${url.origin}) — network is not allowed in tests`);
  }
  return realFetch(input, init);
}) as typeof fetch;

// git: canned answers (test/hermetic/git.ts); default is "not a git repository".
vi.mock('../../src/git.js', async () => {
  const { fakeRunGit } = await import('./git.js');
  return { runGit: fakeRunGit };
});
afterEach(async () => {
  const { resetGit } = await import('./git.js');
  resetGit();
});
