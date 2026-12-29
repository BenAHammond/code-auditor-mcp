/**
 * Spec 50 — R2 resolution layer.
 *
 * Every read surface (CLI command, hook gate, editor) resolves "is a daemon
 * serving this project?" the same way, and the answer is always one of three:
 *
 *   1. **ready** — a daemon is listening and its seed finished; read live state.
 *   2. **not-ready** — a daemon is listening but still indexing; per R3 the
 *      status *is* the answer (never an empty findings list).
 *   3. **absent** — no daemon; run in-process, exactly as before (R2: the
 *      daemon is an optimisation, never a dependency).
 *   4. **stalled** — no daemon, because the last one's audit never returned and
 *      its watchdog killed it (a recent stall marker). A hook reports this as a
 *      broken run naming the deadline; nothing restarts a daemon automatically
 *      until the marker ages out or a seed completes.
 *
 * The socket is the only discovery mechanism: probe it, then ask for status.
 * A daemon that died between the probe and the status request (or left a stale
 * socket file with nobody listening) resolves to `absent` and the caller falls
 * back in-process — there is no "half-alive daemon" state to wedge on.
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { openSync, mkdirSync, readFileSync } from 'node:fs';

import { resolveDaemonSocketPath, resolveDaemonLogPath, resolveDaemonStallPath } from '../dataPaths.js';
import { isDaemonListening, sendSocketRequest } from './socketClient.js';
import type {
  DaemonState,
  DaemonFindingsResult,
  DaemonDiagnosticsResult,
} from './types.js';

/**
 * What resolving the project's daemon found: a ready daemon, one that is still indexing
 * (`not-ready`), none listening (`absent`), or none because its watchdog recorded a
 * stall.
 */
export type ResolutionMode = 'ready' | 'not-ready' | 'absent' | 'stalled';

/** A stall the daemon's watchdog recorded before killing it. */
export interface DaemonStall {
  /** When the watchdog fired (epoch ms). */
  at: number;
  /** The deadline the audit exceeded (ms). */
  stallMs: number;
  /** The daemon log holding the FATAL line. */
  logPath: string | null;
  /** `seed` when the first full audit overran its limit (it was progressing, not blocked). */
  reason?: 'seed';
  /** The files the overrun seed was auditing. */
  filesTotal?: number;
  /** The root the overrun seed was auditing. */
  projectRoot?: string;
}

/**
 * The outcome of looking for the project's daemon: the resolution mode, its socket path,
 * and its state or recorded stall when known.
 */
export interface ResolvedDaemon {
  mode: ResolutionMode;
  socketPath: string;
  state?: DaemonState;
  /** Present when `mode` is `stalled`. */
  stall?: DaemonStall;
}

/** How long a stall keeps the daemon from being started automatically again. */
export const STALL_COOLDOWN_MS = 60 * 60 * 1000;

/**
 * The recent stall recorded for this project, or null when there is none.
 * @param projectRoot - The project root the daemon serves.
 * @param now - The current time (epoch ms).
 * @returns The stall when its marker is younger than {@link STALL_COOLDOWN_MS}.
 */
export function readDaemonStall(projectRoot: string, now = Date.now()): DaemonStall | null {
  let parsed: Partial<DaemonStall>;
  try {
    parsed = JSON.parse(readFileSync(resolveDaemonStallPath(projectRoot), 'utf8'));
  } catch {
    return null;
  }
  if (typeof parsed.at !== 'number' || typeof parsed.stallMs !== 'number') return null;
  if (now - parsed.at >= STALL_COOLDOWN_MS) return null;
  return {
    at: parsed.at, stallMs: parsed.stallMs, logPath: parsed.logPath ?? null,
    ...(parsed.reason === 'seed' ? { reason: 'seed' as const, filesTotal: parsed.filesTotal, projectRoot: parsed.projectRoot } : {}),
  };
}

/**
 * The one-line report a hook prints for a stalled daemon.
 * @param stall - The recorded stall.
 * @returns A message naming the deadline, the time, the log, and how to retry.
 */
export function describeDaemonStall(stall: DaemonStall): string {
  const limit = stall.stallMs < 10_000 ? `${stall.stallMs}ms` : `${Math.round(stall.stallMs / 1000)}s`;
  if (stall.reason === 'seed') {
    const root = stall.projectRoot ?? 'this project';
    return (
      `code-auditor: broken run. The background audit's first pass over ${root}` +
      (stall.filesTotal ? ` (${stall.filesTotal} files)` : '') +
      ` did not finish within its ${limit} limit at ${new Date(stall.at).toISOString()} and was stopped, so no findings are available. ` +
      `If that root holds more than this project's code (other repositories, copies, corpora), narrow it with ` +
      '`includePaths` or `excludePaths` in its .codeauditor.json; if it is all the project, raise `daemon.seedTimeoutMs`. ' +
      (stall.logPath ? `See ${stall.logPath}. ` : '') +
      'Retry with `code-audit daemon start`.'
    );
  }
  return (
    `code-auditor: broken run. The background audit for this project exceeded its ${limit} deadline ` +
    `at ${new Date(stall.at).toISOString()} and was stopped, so no findings are available. ` +
    (stall.logPath ? `See ${stall.logPath}. ` : '') +
    'Retry with `code-audit daemon start`.'
  );
}

/**
 * Why an automatic start (an editor's language client, a hook) must not run: a
 * recent stall, whose audit would only overrun again. An editor restarts a server
 * that exits, so without this an overrunning seed would loop for as long as the
 * editor is open. An explicit retry (`daemon start`) always runs.
 * @param projectRoot - The project root the daemon serves.
 * @param retry - Whether this start is an explicit retry.
 * @returns The stall's report, or null to start.
 */
export function stallRefusal(projectRoot: string, retry: boolean): string | null {
  if (retry) return null;
  const stall = readDaemonStall(projectRoot);
  return stall ? describeDaemonStall(stall) : null;
}

/** Entrypoint for the detached daemon process (mirrors `resolveJobRunnerEntrypoint`). */
function resolveDaemonEntrypoint(): string {
  const current = fileURLToPath(import.meta.url);
  const ext = path.extname(current);
  const dir = path.dirname(current);
  const filename = ext === '.ts' ? 'main.ts' : 'main.js';
  return path.join(dir, filename);
}

/**
 * Probe the socket, then ask for status. Never throws; degrades to `absent`.
 * @param projectRoot - The project root to resolve a daemon for.
 * @returns The resolution mode and socket path (plus state when reachable).
 */
export async function resolveDaemon(projectRoot: string): Promise<ResolvedDaemon> {
  const socketPath = resolveDaemonSocketPath(projectRoot);
  const listening = await isDaemonListening(socketPath);
  if (!listening) {
    const stall = readDaemonStall(projectRoot);
    return stall ? { mode: 'stalled', socketPath, stall } : { mode: 'absent', socketPath };
  }

  const resp = await sendSocketRequest(socketPath, { id: 1, method: 'status', params: {} });
  if (!resp || !resp.ok) return { mode: 'absent', socketPath };
  const state = resp.result as DaemonState;
  if (state?.status === 'ready') return { mode: 'ready', state, socketPath };
  return { mode: 'not-ready', state, socketPath };
}

/**
 * Read the daemon's full-corpus findings, or `null` if it cannot be reached.
 * @param socketPath - The daemon socket to query.
 * @returns The findings result, or null when the daemon is unreachable.
 */
export async function readDaemonFindings(socketPath: string): Promise<DaemonFindingsResult | null> {
  const resp = await sendSocketRequest(socketPath, { id: 2, method: 'findings', params: {} });
  if (!resp || !resp.ok) return null;
  return resp.result as DaemonFindingsResult;
}

/**
 * Read per-file diagnostics for a specific file set, or `null` if unreachable.
 * @param socketPath - The daemon socket to query.
 * @param files - The files to request diagnostics for.
 * @returns The diagnostics result, or null when the daemon is unreachable.
 */
export async function readDaemonDiagnostics(
  socketPath: string,
  files: string[],
): Promise<DaemonDiagnosticsResult | null> {
  const resp = await sendSocketRequest(socketPath, { id: 3, method: 'diagnostics', params: { files } });
  if (!resp || !resp.ok) return null;
  return resp.result as DaemonDiagnosticsResult;
}

/** Ask a daemon to shut down. Resolves true when the request was acknowledged. */
export async function requestDaemonShutdown(socketPath: string): Promise<boolean> {
  const resp = await sendSocketRequest(socketPath, { id: 4, method: 'shutdown', params: {} });
  return !!(resp && resp.ok);
}

/**
 * Start a daemon detached from the caller. Used by `daemon start` (no
 * `--foreground`). The child is `unref`'d so the parent exits immediately; the
 * daemon talks to the ledger, never back to the parent. `spawn` + `unref` (no
 * IPC channel) mirrors the Spec 41 `--detach` pattern — the child survives the
 * parent, not the other way around.
 * @param projectRoot - The project root to serve.
 * @param configName - Optional config name to pass to the daemon.
 * @param retry - An explicit retry (`daemon start`): start even after a recent stall.
 */
export function startDaemonDetached(projectRoot: string, configName?: string, retry = false): void {
  const args = [resolveDaemonEntrypoint(), path.resolve(projectRoot)];
  if (configName) args.push('--config', configName);
  if (retry) args.push('--retry');
  // Redirect stderr to a per-project log (mirrors the Spec 41 `--detach` job log,
  // which uses `['ignore', 'ignore', logFd]`). `stdio: 'ignore'` (stderr →
  // `/dev/null`) crashes the detached seed on macOS, and a silent daemon is
  // undiagnosable anyway — a real log makes `daemon start` failures inspectable.
  const logPath = resolveDaemonLogPath(projectRoot);
  mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = openSync(logPath, 'a');
  // The daemon is a long-running server, never a one-shot hook gate. When the
  // hook starts it (hook mode), strip CODE_AUDITOR_HOOK so the daemon does not
  // inherit hook mode and suppress its own `logMcp` info lines — those are the
  // daemon's primary diagnostic channel, routed here via stderr → logFd.
  const childEnv = { ...process.env };
  delete childEnv.CODE_AUDITOR_HOOK;
  const child = spawn(process.execPath, args, {
    detached: true,
    stdio: ['ignore', 'ignore', logFd],
    env: childEnv,
  });
  child.unref();
}
