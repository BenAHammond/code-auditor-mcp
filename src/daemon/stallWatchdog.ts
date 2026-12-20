/**
 * Stall watchdog for the daemon.
 *
 * The daemon runs its audits on the main thread, so an analyzer that never
 * returns (a super-linear path, an infinite loop) blocks the event loop. While
 * it is blocked nothing JavaScript-side can run: not the idle timer, not the
 * SIGTERM handler. Such a daemon once spun at 100% CPU for 28 hours and ignored
 * `kill`.
 *
 * The watchdog is a worker thread with its own event loop. The main thread
 * bumps a shared heartbeat counter every second; the worker checks it four
 * times a second and counts the consecutive checks that saw no bump. Time is counted
 * in the worker's own checks, never the wall clock: a machine that sleeps for
 * an hour costs one missed check on wake, not an hour of silence (a wall-clock
 * age once killed a healthy daemon after a laptop sleep). When the missed
 * checks cover `stallMs`, the worker writes a loud line to
 * stderr (fd 2 directly: a worker's `console` output is relayed through the
 * blocked main thread and would never appear) and then acts:
 *
 * - `kill` (production): record the stall in a marker file beside the daemon
 *   log (see `resolveDaemonStallPath`), then SIGKILL the process. While the
 *   marker is recent, a hook reports a broken run naming the deadline rather
 *   than passing silently, and no new daemon is started into the same stall.
 *   The existing crash recovery cleans up after the kill: the next daemon
 *   removes the stale socket and reclaims the lease.
 * - `flag` (tests): set a shared flag instead, so a test can block its own main
 *   thread and observe the detection without being killed.
 */

import { Worker } from 'node:worker_threads';

/** Default: two minutes with no heartbeat. No healthy synchronous stretch comes close. */
export const DEFAULT_STALL_MS = 120_000;

/** How often the main thread bumps the heartbeat and the worker checks it. */
const BEAT_MS = 1_000;

/** How often the worker checks: several checks per beat, so a late beat is not a whole missed second. */
const CHECK_MS = 250;

/** Plain JavaScript, evaluated in the worker (no TS loader needed there). */
const WORKER_SOURCE = `
const { workerData } = require('node:worker_threads');
const { writeSync, writeFileSync, mkdirSync } = require('node:fs');
const { dirname } = require('node:path');
const { beat, flag, stallMs, checkMs, action, pid, markerPath, logPath } = workerData;
const beats = new BigInt64Array(beat);
const flags = new Int32Array(flag);
let last = Atomics.load(beats, 0);
let missed = 0;
for (;;) {
  // Wakes early when the main thread asks the watchdog to stop.
  Atomics.wait(flags, 1, 0, checkMs);
  if (Atomics.load(flags, 1) === 1) break;
  const now = Atomics.load(beats, 0);
  if (now !== last) { last = now; missed = 0; continue; }
  missed++;
  const age = missed * checkMs;
  if (age <= stallMs) continue;
  const fmt = (ms) => (ms < 10000 ? ms + 'ms' : Math.round(ms / 1000) + 's');
  const line = '[code-auditor-daemon] FATAL: event loop blocked for ' + fmt(age) +
    ' (limit ' + fmt(stallMs) + '); an analysis never returned. ' +
    (action === 'kill' ? 'Killing daemon pid ' + pid + '; hooks report a broken run until code-audit daemon start runs or an hour passes.' : 'Stall flagged.') + '\\n';
  try { writeSync(2, line); } catch {}
  if (markerPath) {
    try {
      mkdirSync(dirname(markerPath), { recursive: true });
      writeFileSync(markerPath, JSON.stringify({ at: Date.now(), stallMs, pid, logPath }) + '\\n');
    } catch (err) {
      try { writeSync(2, '[code-auditor-daemon] could not record the stall at ' + markerPath + ': ' + err.message + '\\n'); } catch {}
    }
  }
  if (action === 'kill') process.kill(pid, 'SIGKILL');
  Atomics.store(flags, 0, 1);
  break;
}
`;

/** Options for {@link startStallWatchdog}. */
export interface StallWatchdogOptions {
  /** Milliseconds without a heartbeat before the daemon counts as stuck. */
  stallMs?: number;
  /** `kill` the process (production) or only set the stall flag (tests). */
  action?: 'kill' | 'flag';
  /** Where to record the stall before acting, so clients report it (production only). */
  markerPath?: string;
  /** The daemon log the marker points readers to. */
  logPath?: string;
}

/** A running watchdog. */
export interface StallWatchdog {
  /** Resolves once the checker thread is running (it boots asynchronously). */
  ready(): Promise<void>;
  /** True once a stall was detected (only observable with `action: 'flag'`). */
  stalled(): boolean;
  /** Stop the heartbeat and the worker. */
  stop(): Promise<void>;
}

/**
 * Resolve the stall limit from `CODE_AUDITOR_DAEMON_STALL_MS`, else the default.
 * @returns The stall limit in milliseconds.
 */
export function stallMsFromEnv(): number {
  const raw = Number(process.env.CODE_AUDITOR_DAEMON_STALL_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STALL_MS;
}

/**
 * Start the watchdog: a heartbeat on this thread and a checker on a worker thread.
 * @param options - Stall limit and action.
 * @returns A handle to query and stop the watchdog.
 */
export function startStallWatchdog(options: StallWatchdogOptions = {}): StallWatchdog {
  const stallMs = options.stallMs ?? stallMsFromEnv();
  const action = options.action ?? 'kill';
  const beat = new SharedArrayBuffer(8);
  const flag = new SharedArrayBuffer(8); // [0] = stalled, [1] = stop requested
  const beats = new BigInt64Array(beat);
  const flags = new Int32Array(flag);
  const stamp = (): void => {
    Atomics.add(beats, 0, 1n);
  };
  stamp();
  const timer = setInterval(stamp, BEAT_MS);
  timer.unref();

  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: {
      beat,
      flag,
      stallMs,
      checkMs: CHECK_MS,
      action,
      pid: process.pid,
      markerPath: options.markerPath ?? null,
      logPath: options.logPath ?? null,
    },
  });
  // The watchdog must never keep a finished daemon alive.
  worker.unref();
  const online = new Promise<void>((resolve) => worker.once('online', () => resolve()));
  // A watchdog that failed to run protects nothing; say so rather than fail quietly.
  worker.on('error', (err: Error) => {
    process.stderr.write(`[code-auditor-daemon] stall watchdog failed: ${err?.message ?? err}\n`);
  });

  return {
    ready: () => online,
    stalled: () => Atomics.load(flags, 0) === 1,
    stop: async () => {
      clearInterval(timer);
      Atomics.store(flags, 1, 1);
      Atomics.notify(flags, 1);
      await worker.terminate();
    },
  };
}
