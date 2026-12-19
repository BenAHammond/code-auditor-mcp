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
 * stamps a shared heartbeat every second; the worker checks it every second.
 * When the heartbeat is older than `stallMs`, the worker writes a loud line to
 * stderr (fd 2 directly: a worker's `console` output is relayed through the
 * blocked main thread and would never appear) and then acts:
 *
 * - `kill` (production): SIGKILL the process. The existing crash recovery
 *   applies: the next daemon removes the stale socket and reclaims the lease,
 *   and a client whose daemon vanished gets no answer and runs the audit
 *   itself. A stuck run never reports as clean.
 * - `flag` (tests): set a shared flag instead, so a test can block its own main
 *   thread and observe the detection without being killed.
 */

import { Worker } from 'node:worker_threads';

/** Default: two minutes with no heartbeat. No healthy synchronous stretch comes close. */
export const DEFAULT_STALL_MS = 120_000;

/** How often the main thread stamps the heartbeat and the worker checks it. */
const BEAT_MS = 1_000;

/** Plain JavaScript, evaluated in the worker (no TS loader needed there). */
const WORKER_SOURCE = `
const { workerData } = require('node:worker_threads');
const { writeSync } = require('node:fs');
const { beat, flag, stallMs, beatMs, action, pid } = workerData;
const beats = new BigInt64Array(beat);
const flags = new Int32Array(flag);
for (;;) {
  // Wakes early when the main thread asks the watchdog to stop.
  Atomics.wait(flags, 1, 0, beatMs);
  if (Atomics.load(flags, 1) === 1) break;
  const age = Date.now() - Number(Atomics.load(beats, 0));
  if (age <= stallMs) continue;
  const fmt = (ms) => (ms < 10000 ? ms + 'ms' : Math.round(ms / 1000) + 's');
  const line = '[code-auditor-daemon] FATAL: event loop blocked for ' + fmt(age) +
    ' (limit ' + fmt(stallMs) + '); an analysis never returned. ' +
    (action === 'kill' ? 'Killing daemon pid ' + pid + '; the next request starts a fresh one.' : 'Stall flagged.') + '\\n';
  try { writeSync(2, line); } catch {}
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
}

/** A running watchdog. */
export interface StallWatchdog {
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
    Atomics.store(beats, 0, BigInt(Date.now()));
  };
  stamp();
  const timer = setInterval(stamp, BEAT_MS);
  timer.unref();

  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: { beat, flag, stallMs, beatMs: BEAT_MS, action, pid: process.pid },
  });
  // The watchdog must never keep a finished daemon alive.
  worker.unref();

  return {
    stalled: () => Atomics.load(flags, 0) === 1,
    stop: async () => {
      clearInterval(timer);
      Atomics.store(flags, 1, 1);
      Atomics.notify(flags, 1);
      await worker.terminate();
    },
  };
}
