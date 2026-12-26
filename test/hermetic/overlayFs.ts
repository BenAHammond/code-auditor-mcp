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

  wrapPathCalls(sync, { mem, real, memFds, whiteouts, abs, ensureParent, copyUp, reader });
  const watch = hearWrites(sync, abs);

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
    watch,
    watchFile: () => undefined,
    unwatchFile: () => undefined,
  };

  return { ...real, ...callback, ...sync, ...streams, promises: { ...real.promises, ...promises }, constants: real.constants };
}

/**
 * A recursive `fs.watch` over the overlay: wraps the sync writers in place so
 * that every write, edit, rename and delete under a watched directory reaches
 * its listener, as a real watcher does (one 'change' or 'rename' event per path,
 * relative to the watched root, on a later tick).
 * @param sync - The overlay's sync API, whose writers are wrapped in place.
 * @param abs - Resolves a path argument to an absolute path.
 * @returns The `watch` function the overlay module exposes.
 */
function hearWrites(sync: Record<string, AnyFn>, abs: (p: unknown) => string): AnyFn {
  const watchers = new Set<{ root: string; listener: (event: string, filename: string) => void }>();
  const notify = (event: string, p: unknown): void => {
    const a = abs(p);
    for (const w of watchers) {
      const rel = path.relative(w.root, a);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      setImmediate(() => { if (watchers.has(w)) w.listener(event, rel); });
    }
  };
  const heard: Array<[string, string, number[]]> = [
    ['writeFileSync', 'change', [0]], ['appendFileSync', 'change', [0]], ['truncateSync', 'change', [0]],
    ['copyFileSync', 'change', [1]], ['renameSync', 'rename', [0, 1]], ['unlinkSync', 'rename', [0]], ['rmSync', 'rename', [0]],
  ];
  for (const [name, event, targets] of heard) {
    const fn = sync[name];
    if (!fn) continue;
    sync[name] = (...args) => {
      const result = fn(...args);
      for (const i of targets) notify(event, args[i]);
      return result;
    };
  }
  return (p: unknown, opts: unknown, cb?: unknown) => {
    const listener = (typeof opts === 'function' ? opts : cb) as ((event: string, filename: string) => void) | undefined;
    const w = { root: abs(p), listener: listener ?? (() => undefined) };
    watchers.add(w);
    return { close() { watchers.delete(w); }, on() { return this; }, ref() { return this; }, unref() { return this; } };
  };
}

/** What the per-call wrappers need from the overlay. */
type OverlayParts = {
  mem: typeof NodeFs;
  real: typeof NodeFs;
  memFds: Set<number>;
  whiteouts: Set<string>;
  abs: (p: unknown) => string;
  ensureParent: (p: string) => void;
  copyUp: (p: string) => void;
  reader: (p: string) => typeof NodeFs;
};

/** The function an fs module exposes under `name`. */
function fnOf(fs: object, name: string): AnyFn {
  return Reflect.get(fs, name);
}

/**
 * Add the per-call wrappers to the overlay's sync API: creating writes go to the
 * volume (with parents), edits copy the real file up first, reads try memory
 * then disk, and fd calls reach the backend that opened the fd.
 * @param sync - The overlay's sync API, extended in place.
 * @param parts - The overlay's volume, disk and path helpers.
 */
function wrapPathCalls(sync: Record<string, AnyFn>, parts: OverlayParts): void {
  const { mem, real, memFds, whiteouts, abs, ensureParent, copyUp, reader } = parts;
  // Writes that create or replace a path: the volume, with parents.
  for (const name of ['writeFileSync', 'mkdirSync', 'symlinkSync', 'linkSync']) {
    const target = name === 'symlinkSync' || name === 'linkSync' ? 1 : 0;
    sync[name] = (...args) => {
      const a = abs(args[target]);
      args[target] = a;
      ensureParent(a);
      whiteouts.delete(a);
      return fnOf(mem, name)(...args);
    };
  }
  // Edits of an existing path: copy it up first.
  for (const name of ['appendFileSync', 'truncateSync', 'utimesSync', 'lutimesSync', 'chmodSync', 'lchmodSync', 'chownSync', 'lchownSync']) {
    sync[name] = (p, ...rest) => {
      const a = abs(p);
      copyUp(a);
      ensureParent(a);
      whiteouts.delete(a);
      return fnOf(mem, name)(a, ...rest);
    };
  }
  // Reads: memory first, then the real disk.
  for (const name of ['readFileSync', 'statSync', 'lstatSync', 'accessSync', 'readlinkSync', 'opendirSync']) {
    sync[name] = (p, ...rest) => {
      if (typeof p === 'number') return fnOf(memFds.has(p) ? mem : real, name)(p, ...rest);
      const a = abs(p);
      return fnOf(reader(a), name)(a, ...rest);
    };
  }
  // fd operations: the backend that opened the fd.
  for (const name of ['readSync', 'writeSync', 'fstatSync', 'fsyncSync', 'fdatasyncSync', 'ftruncateSync', 'futimesSync', 'writevSync', 'readvSync', 'fchmodSync', 'fchownSync']) {
    sync[name] = (fd, ...rest) => fnOf(memFds.has(fd as number) ? mem : real, name)(fd, ...rest);
  }
}
