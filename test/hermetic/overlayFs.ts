/**
 * An overlay filesystem for tests: every write lands in an in-memory volume, and
 * a read falls through to the real disk only when the path was never written or
 * deleted in memory. Tests can read the repo's own files (fixtures, WASM
 * grammars) but never write to, or delete from, the real disk.
 *
 * - Writes (writeFile, mkdir, mkdtemp, rename, copyFile, cp, symlink, open for
 *   writing, createWriteStream, …) go to the volume, creating parent dirs there.
 *   An edit of a real file (appendFile, truncate, chmod, …) copies it up first.
 * - Deletes of a real path record a whiteout: the path then reads as absent.
 * - A directory that exists both in memory and on disk lists the union.
 * - File descriptors from the volume are tracked, so fd operations reach the
 *   backend that opened them.
 * - `os.tmpdir()` is a directory inside the volume (see setup.ts).
 */
import { Volume, createFsFromVolume } from 'memfs';
import * as path from 'node:path';
import type * as NodeFs from 'node:fs';

type AnyFn = (...args: unknown[]) => unknown;

/** The in-memory temp dir every test's `os.tmpdir()` returns. */
export const VIRTUAL_TMP = '/hermetic-tmp';

/** The in-memory cache root every test's XDG_CACHE_HOME points at. */
export const VIRTUAL_CACHE = `${VIRTUAL_TMP}/ca-test-cache-run`;

const WRITE_FLAGS = /[wa+]/;

/**
 * Build an overlay `fs` module over `real`.
 * @param real - The real `node:fs` module (from `vi.importActual`).
 * @returns The overlay module: the callback/sync API plus `promises`.
 */
export function createOverlayFs(real: typeof NodeFs): Record<string, unknown> {
  const vol = new Volume();
  const mem = createFsFromVolume(vol) as unknown as typeof NodeFs;
  vol.mkdirSync(VIRTUAL_CACHE, { recursive: true });
  const whiteouts = new Set<string>();
  const memFds = new Set<number>();

  const abs = (p: unknown): string => path.resolve(typeof p === 'string' ? p : p instanceof URL ? p.pathname : String(p));
  const inMem = (p: string): boolean => {
    try {
      mem.lstatSync(p);
      return true;
    } catch {
      return false;
    }
  };
  const whitedOut = (p: string): boolean => {
    for (let d = p; ; d = path.dirname(d)) {
      if (whiteouts.has(d)) return true;
      if (d === path.dirname(d)) return false;
    }
  };
  const onDisk = (p: string): boolean => !whitedOut(p) && real.existsSync(p);
  /** The backend a read of `p` uses. */
  const reader = (p: string): typeof NodeFs => (inMem(p) || whitedOut(p) || !real.existsSync(p) ? mem : real);
  const ensureParent = (p: string): void => {
    mem.mkdirSync(path.dirname(p), { recursive: true });
  };
  /** Copy a real file or directory into the volume (before editing it there). */
  const copyUp = (p: string): void => {
    if (inMem(p) || !onDisk(p)) return;
    const st = real.lstatSync(p);
    ensureParent(p);
    if (st.isDirectory()) {
      mem.mkdirSync(p, { recursive: true });
      for (const name of real.readdirSync(p)) copyUp(path.join(p, name));
    } else if (st.isSymbolicLink()) {
      mem.symlinkSync(real.readlinkSync(p), p);
    } else {
      mem.writeFileSync(p, real.readFileSync(p));
    }
  };
  const forget = (p: string): void => {
    if (onDisk(p)) whiteouts.add(p);
  };
  const isWriteFlag = (flags: unknown): boolean =>
    typeof flags === 'string' ? WRITE_FLAGS.test(flags) : typeof flags === 'number' && (flags & (real.constants.O_WRONLY | real.constants.O_RDWR | real.constants.O_CREAT)) !== 0;

  const sync: Record<string, AnyFn> = {
    existsSync: (p) => {
      const a = abs(p);
      return inMem(a) || onDisk(a);
    },
    readdirSync: (p, opts) => {
      const a = abs(p);
      const fromMem = inMem(a) ? (mem.readdirSync(a, opts as never) as unknown[]) : [];
      const fromDisk = onDisk(a) && real.statSync(a).isDirectory() ? (real.readdirSync(a, opts as never) as unknown[]) : [];
      if (!inMem(a) && !onDisk(a)) return mem.readdirSync(a, opts as never); // throws ENOENT
      const nameOf = (e: unknown): string => (typeof e === 'string' ? e : (e as { name: string }).name);
      const memNames = new Set(fromMem.map(nameOf));
      return [...fromMem, ...fromDisk.filter((e) => !memNames.has(nameOf(e)) && !whitedOut(path.join(a, nameOf(e))))];
    },
    rmSync: (p, opts) => {
      const a = abs(p);
      const existed = inMem(a) || onDisk(a);
      if (inMem(a)) mem.rmSync(a, opts as never);
      forget(a);
      if (!existed && !(opts as { force?: boolean } | undefined)?.force) mem.rmSync(a, opts as never); // throws ENOENT
    },
    rmdirSync: (p, opts) => sync.rmSync(p, { recursive: (opts as { recursive?: boolean } | undefined)?.recursive ?? false, force: false }),
    unlinkSync: (p) => sync.rmSync(p, { force: false }),
    mkdtempSync: (prefix, opts) => {
      ensureParent(abs(prefix) + 'x');
      return mem.mkdtempSync(abs(prefix), opts as never);
    },
    renameSync: (from, to) => {
      const a = abs(from);
      const b = abs(to);
      copyUp(a);
      ensureParent(b);
      mem.renameSync(a, b);
      forget(a);
      whiteouts.delete(b);
    },
    copyFileSync: (from, to) => {
      const b = abs(to);
      ensureParent(b);
      mem.writeFileSync(b, reader(abs(from)).readFileSync(abs(from)));
      whiteouts.delete(b);
    },
    cpSync: (from, to, opts) => {
      const a = abs(from);
      const b = abs(to);
      const st = reader(a).statSync(a);
      if (st.isDirectory()) {
        mem.mkdirSync(b, { recursive: true });
        for (const name of sync.readdirSync(a) as string[]) sync.cpSync(path.join(a, name), path.join(b, name), opts);
      } else {
        sync.copyFileSync(a, b);
      }
    },
    openSync: (p, flags, mode) => {
      const a = abs(p);
      if (isWriteFlag(flags ?? 'r')) {
        copyUp(a);
        ensureParent(a);
        whiteouts.delete(a);
      }
      const backend = isWriteFlag(flags ?? 'r') ? mem : reader(a);
      const fd = backend.openSync(a, flags as never, mode as never);
      if (backend === mem) memFds.add(fd);
      return fd;
    },
    closeSync: (fd) => {
      const n = fd as number;
      if (memFds.delete(n)) return mem.closeSync(n);
      return real.closeSync(n);
    },
    realpathSync: Object.assign(
      (p: unknown, opts: unknown) => {
        const a = abs(p);
        return inMem(a) ? mem.realpathSync(a, opts as never) : reader(a).realpathSync(a, opts as never);
      },
      {
        native: (p: unknown, opts: unknown) => {
          const a = abs(p);
          return inMem(a) ? mem.realpathSync(a, opts as never) : reader(a).realpathSync.native(a, opts as never);
        },
      },
    ),
  };

  // Writes that create or replace a path: the volume, with parents.
  for (const name of ['writeFileSync', 'mkdirSync', 'symlinkSync', 'linkSync']) {
    const target = name === 'symlinkSync' || name === 'linkSync' ? 1 : 0;
    sync[name] = (...args) => {
      const a = abs(args[target]);
      args[target] = a;
      ensureParent(a);
      whiteouts.delete(a);
      return (mem as unknown as Record<string, AnyFn>)[name](...args);
    };
  }
  // Edits of an existing path: copy it up first.
  for (const name of ['appendFileSync', 'truncateSync', 'utimesSync', 'lutimesSync', 'chmodSync', 'lchmodSync', 'chownSync', 'lchownSync']) {
    sync[name] = (p, ...rest) => {
      const a = abs(p);
      copyUp(a);
      ensureParent(a);
      whiteouts.delete(a);
      return (mem as unknown as Record<string, AnyFn>)[name](a, ...rest);
    };
  }
  // Reads: memory first, then the real disk.
  for (const name of ['readFileSync', 'statSync', 'lstatSync', 'accessSync', 'readlinkSync', 'opendirSync']) {
    sync[name] = (p, ...rest) => {
      if (typeof p === 'number') return (memFds.has(p) ? (mem as unknown as Record<string, AnyFn>) : (real as unknown as Record<string, AnyFn>))[name](p, ...rest);
      const a = abs(p);
      return (reader(a) as unknown as Record<string, AnyFn>)[name](a, ...rest);
    };
  }
  // fd operations: the backend that opened the fd.
  for (const name of ['readSync', 'writeSync', 'fstatSync', 'fsyncSync', 'fdatasyncSync', 'ftruncateSync', 'futimesSync', 'writevSync', 'readvSync', 'fchmodSync', 'fchownSync']) {
    sync[name] = (fd, ...rest) => ((memFds.has(fd as number) ? mem : real) as unknown as Record<string, AnyFn>)[name](fd, ...rest);
  }

  const promises: Record<string, AnyFn> = {};
  const callback: Record<string, AnyFn> = {};
  for (const [name, fn] of Object.entries(sync)) {
    const base = name.slice(0, -'Sync'.length);
    promises[base] = async (...args) => fn(...args);
    callback[base] = (...args) => {
      const cb = typeof args[args.length - 1] === 'function' ? (args.pop() as AnyFn) : undefined;
      let result: unknown;
      try {
        result = fn(...args);
      } catch (e) {
        if (cb) process.nextTick(() => cb(e));
        return;
      }
      if (cb) process.nextTick(() => (base === 'exists' ? cb(result) : cb(null, result)));
    };
  }
  promises.rm = async (p, opts) => sync.rmSync(p, opts);
  // A FileHandle from the backend that owns the path (writes: the volume).
  promises.open = async (p, flags, mode) => {
    const a = abs(p);
    const writing = isWriteFlag(flags ?? 'r');
    if (writing) {
      copyUp(a);
      ensureParent(a);
      whiteouts.delete(a);
    }
    const backend = writing ? mem : reader(a);
    return backend.promises.open(a, flags as never, mode as never);
  };

  const streams = {
    createReadStream: (p: unknown, opts: unknown) => {
      const a = abs(p);
      return reader(a).createReadStream(a, opts as never);
    },
    createWriteStream: (p: unknown, opts: unknown) => {
      const a = abs(p);
      ensureParent(a);
      whiteouts.delete(a);
      return mem.createWriteStream(a, opts as never);
    },
    // A watcher over a virtual tree never fires; tests do not depend on fs events.
    watch: () => ({ close() {}, on() { return this; }, ref() { return this; }, unref() { return this; } }),
    watchFile: () => undefined,
    unwatchFile: () => undefined,
  };

  return { ...real, ...callback, ...sync, ...streams, promises: { ...real.promises, ...promises }, constants: real.constants };
}
