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
import { createOverlayFs, VIRTUAL_CACHE, VIRTUAL_TMP } from './overlayFs.js';

// Caches (code index, grammars' derived data) resolve inside the in-memory temp dir.
process.env.XDG_CACHE_HOME = VIRTUAL_CACHE;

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
// database path opens an in-memory database backed by the overlay file.
// - open: the file is created in the overlay (as SQLite does); SQLite bytes
//   already there (a copied fixture) are deserialized into the database.
// - close: the database is serialized back into the overlay file, and that
//   handle refuses further calls ("database is not open"), as a real one does.
// - reopen: the live database is reused unless its file was deleted.
vi.mock('../../src/sqlite/driver.js', async () => {
  const real = await vi.importActual<typeof import('../../src/sqlite/driver.js')>('../../src/sqlite/driver.js');
  type Db = import('../../src/sqlite/types.js').SqliteDatabase;
  const byPath = shared.dbs as Map<string, Db>;
  const fs = (await overlay()) as unknown as typeof import('node:fs');
  /** The node:sqlite handle under the driver wrapper (serialize/deserialize), if any. */
  const handle = (db: Db) => (db as unknown as { db?: { serialize?: () => Uint8Array; deserialize?: (b: Uint8Array) => void } }).db;
  const isSqlite = (bytes: Buffer) => bytes.subarray(0, 16).toString('latin1') === 'SQLite format 3\0';
  const save = (dbPath: string, db: Db) => {
    const h = handle(db);
    if (h?.serialize && fs.existsSync(dbPath)) fs.writeFileSync(dbPath, Buffer.from(h.serialize()));
  };
  const openSqlite: typeof real.openSqlite = (dbPath, opts) => {
    if (dbPath === ':memory:') return real.openSqlite(dbPath, opts);
    let db = byPath.get(dbPath);
    if (db && !fs.existsSync(dbPath)) {
      byPath.delete(dbPath);
      db = undefined;
    }
    if (!db) {
      const bytes = fs.existsSync(dbPath) ? fs.readFileSync(dbPath) : Buffer.alloc(0);
      if (bytes.length > 0 && !isSqlite(bytes)) throw new Error('file is not a database');
      db = real.openSqlite(':memory:', opts);
      if (bytes.length > 0) {
        // A WAL-mode file (header bytes 18/19 = 2) cannot be opened in memory; a
        // copied file without its -wal is its checkpointed state, so load it in
        // rollback-journal mode (1/1). Only the journal mode differs.
        const image = new Uint8Array(bytes);
        if (image[18] === 2) image[18] = 1;
        if (image[19] === 2) image[19] = 1;
        handle(db)?.deserialize?.(image);
      }
      else fs.writeFileSync(dbPath, '');
      byPath.set(dbPath, db);
    }
    const live = db;
    // Each open is its own handle, as with a real driver: once closed it
    // refuses every call the way node:sqlite does, while a reopen of the path
    // reaches the same in-memory database.
    let closed = false;
    return new Proxy(live, {
      get: (target, key) => {
        if (key === 'close') return () => { if (!closed) save(dbPath, target); closed = true; };
        const value = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        return closed ? () => { throw new Error('database is not open'); } : value.bind(target);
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
  // No per-run memo under test: a test may change its canned answers mid-run.
  return { runGit: fakeRunGit, withGitMemo: <T,>(fn: () => Promise<T>): Promise<T> => fn() };
});
afterEach(async () => {
  const { resetGit } = await import('./git.js');
  resetGit();
});

// `audit --detach`: the job runs to completion in this process (the CLI awaits
// the launch), instead of spawning workers/auditJobRunner.
vi.mock('../../src/detachedAudit.js', () => ({
  launchDetachedAudit: async (launch: { jobId: string; argsJson: string; defaultsJson: string }) => {
    const { initializeLanguages, initParsers } = await import('../../src/languages/index.js');
    const { runAuditJob } = await import('../../src/mcpAuditJobs.js');
    initializeLanguages();
    await initParsers();
    await runAuditJob(launch.jobId, JSON.parse(launch.argsJson), JSON.parse(launch.defaultsJson));
  },
}));

// Unix-domain sockets in memory (test/hermetic/net.ts); TCP stays real.
const memNet = vi.hoisted(() => async () => {
  const real = await vi.importActual<typeof import('node:net')>('node:net');
  const { createMemNet } = await import('./net.js');
  const net = createMemNet(real);
  return { ...net, default: net };
});
vi.mock('node:net', memNet);
vi.mock('net', memNet);
