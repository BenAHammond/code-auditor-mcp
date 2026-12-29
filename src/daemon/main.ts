#!/usr/bin/env node

/**
 * Spec 50 — the daemon process entry point.
 *
 * Spawned by `code-audit daemon start` (detached, socket face only) or run in
 * the foreground with `--foreground`. It owns the store and the pipeline and
 * serves the Unix socket (Face B). With `--lsp` it also serves the LSP face
 * (Face A) over stdio from the same core — one daemon, two faces (R1). The
 * editor's VS Code client spawns `code-auditor-daemon --lsp <root>`.
 *
 * Arguments (internal — the CLI's `daemon` command is the public surface):
 *   <projectRoot>                 project root to serve (default: cwd)
 *   --config <name>               config name
 *   --idle-timeout-ms <n>         idle timeout override (else env/config/default)
 *   --foreground                  log state transitions to stderr instead of running silent
 *   --lsp                         also serve the LSP face over stdio
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { realpathSync } from 'node:fs';
import { DaemonCore } from './core.js';
import { SocketFace } from './socketServer.js';
import { LspFace } from './lspServer.js';
import { isDaemonListening } from './socketClient.js';
import { resolveDaemonSocketPath, resolveDaemonStallPath, resolveDaemonLogPath } from '../dataPaths.js';
import { resolveProjectConfig } from '../config/configLoader.js';
import { PACKAGE_VERSION } from '../constants.js';
import { parseArgs, USAGE } from './args.js';
import { startStallWatchdog } from './stallWatchdog.js';
import { stallRefusal } from './resolve.js';

const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
/** The longest a first full audit may run before it is abandoned as a stall. */
const DEFAULT_SEED_TIMEOUT_MS = 15 * 60 * 1000;

/** Statuses during which an audit runs on the main thread. */
const AUDITING: ReadonlySet<string> = new Set(['starting', 'indexing', 'reindexing']);

/**
 * Install graceful SIGINT/SIGTERM handlers only while no audit is running.
 *
 * A JavaScript signal handler runs on the event loop, which an audit occupies
 * (and a stuck one never frees), so a handler installed during an audit turns
 * `kill` into a no-op. Without a listener the signal keeps its OS default and
 * terminates at once; the existing crash recovery (stale socket removal, lease
 * reclaim, client fallback) covers that exit.
 * @param core - Emits `state` events carrying the daemon status.
 * @param handlers - The graceful handler per signal.
 * @param proc - The process to install on (a stand-in in tests).
 */
export function followAuditsWithExitSignals(
  core: Pick<NodeJS.EventEmitter, 'on'>,
  handlers: Record<'SIGINT' | 'SIGTERM', () => void>,
  proc: Pick<NodeJS.Process, 'on' | 'off'> = process,
): void {
  let installed = false;
  const apply = (auditing: boolean): void => {
    if (auditing === !installed) return;
    for (const [signal, handler] of Object.entries(handlers)) {
      if (auditing) proc.off(signal, handler);
      else proc.on(signal, handler);
    }
    installed = !auditing;
  };
  apply(true);
  core.on('state', (state: { status: string }) => apply(AUDITING.has(state.status)));
}

/** A positive finite number of milliseconds, or undefined. */
const positiveMs = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;

/**
 * A daemon duration: the CLI argument, else the environment variable, else the
 * project config's `daemon` key, else the default. A value that is not a
 * positive finite number counts as unset at every step.
 * @param arg - The CLI argument, when given.
 * @param envName - The environment override (`CODE_AUDITOR_DAEMON_IDLE_MS`).
 * @param fromConfig - The project config's value, read only when needed.
 * @param fallback - The default.
 * @returns The duration in milliseconds.
 */
async function daemonMs(arg: number | undefined, envName: string, fromConfig: () => Promise<unknown>, fallback: number): Promise<number> {
  const configured = await fromConfig().catch((err: Error) => {
    // An unreadable config is reported where the audit loads it; here it only means the default.
    console.error(`[code-auditor-daemon] could not read the project config (${err.message}); using the default`);
    return undefined;
  });
  return positiveMs(arg) ?? positiveMs(Number(process.env[envName])) ?? positiveMs(configured) ?? fallback;
}

/**
 * Settings for running the daemon process: project, timeouts, whether to retry after a
 * recorded stall, foreground logging and whether to also serve LSP over stdio.
 */
export interface DaemonRunOptions {
  projectRoot: string;
  configName?: string;
  idleTimeoutMs?: number;
  seedTimeoutMs?: number;
  /** An explicit retry (`daemon start`): start even after a recent stall. */
  retry?: boolean;
  /** Log state transitions to stderr (foreground) instead of running silent. */
  foreground?: boolean;
  /** Serve the LSP face over stdio (Face A) in addition to the socket face. */
  lsp?: boolean;
}

/**
 * Run the daemon in-process, blocking until a signal / idle timeout / socket
 * `shutdown` request. Shared by the detached entry (`main.ts`'s own `main`) and
 * the CLI's `daemon start --foreground`, so the two never drift on lifecycle.
 * @param options - Project root, config name, idle timeout, and face flags.
 * @returns A promise that resolves once the daemon has been stopped.
 */
export async function runDaemonForeground(options: DaemonRunOptions): Promise<void> {
  const projectRoot = path.resolve(options.projectRoot);
  const socketPath = resolveDaemonSocketPath(projectRoot);
  const foreground = !!options.foreground;
  const lsp = !!options.lsp;

  // R5 — one daemon per project root. If a live daemon already owns the socket,
  // a second *socket-only* daemon exits rather than stealing the socket. The LSP
  // face is the exception: the editor needs a language server even when a
  // detached daemon already owns the socket, so `--lsp` runs its own core and
  // simply skips the socket bind instead of exiting. (The lease is the durable
  // backstop; the socket bind is the immediate guard.)
  const socketOwned = await isDaemonListening(socketPath);
  if (socketOwned && !lsp) {
    if (foreground) console.error('[code-auditor-daemon] already running for this project; exiting');
    process.exit(0);
  }

  const refusal = stallRefusal(projectRoot, !!options.retry);
  if (refusal) {
    console.error(refusal);
    process.exit(1);
  }

  // Durations: CLI arg → env → config → default. No/invalid config falls through to the default.
  const daemonConfig = async () => (await resolveProjectConfig(projectRoot)).config.daemon;
  const idleTimeoutMs = await daemonMs(options.idleTimeoutMs, 'CODE_AUDITOR_DAEMON_IDLE_MS', async () => (await daemonConfig())?.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);
  const seedTimeoutMs = await daemonMs(options.seedTimeoutMs, 'CODE_AUDITOR_DAEMON_SEED_MS', async () => (await daemonConfig())?.seedTimeoutMs, DEFAULT_SEED_TIMEOUT_MS);

  let lastStatus: string | undefined;
  const core = new DaemonCore({
    projectRoot,
    configName: options.configName,
    idleTimeoutMs,
    seedTimeoutMs,
    stallLogPath: resolveDaemonLogPath(projectRoot),
    onState: (state) => {
      // `state` fires on every progress tick; log status transitions only.
      if (!foreground || state.status === lastStatus) return;
      lastStatus = state.status;
      console.error(`[code-auditor-daemon] ${state.status}`);
    },
  });
  const face = new SocketFace({ core, socketPath });
  const lspFace = lsp ? new LspFace({ core, foreground }) : null;

  // A single exit path: whatever triggers a shutdown (SIGINT/SIGTERM, idle
  // timeout, a `shutdown` socket request, or an LSP `exit`) runs through
  // `core.shutdown`, which emits `shutdown`; that listener stops both faces and
  // exits.
  // An analysis that never returns blocks this thread, and with it the idle
  // timer and the signal handlers. The watchdog runs on its own thread and
  // kills a daemon whose event loop stays blocked past the stall limit.
  const watchdog = startStallWatchdog({
    markerPath: resolveDaemonStallPath(projectRoot),
    logPath: resolveDaemonLogPath(projectRoot),
  });
  let finished = false;
  const finish = async (): Promise<void> => {
    if (finished) return;
    finished = true;
    await watchdog.stop();
    if (!(socketOwned && lsp)) await face.stop();
    if (lspFace) lspFace.stop();
    process.exit(0);
  };
  core.on('shutdown', () => void finish());
  followAuditsWithExitSignals(core, {
    SIGINT: () => void core.shutdown('SIGINT'),
    SIGTERM: () => void core.shutdown('SIGTERM'),
  });

  // Bind the socket first so an early client gets a truthful `indexing` status
  // (R3) rather than a connection refused. In `--lsp` mode with a socket already
  // owned by a detached daemon, skip the bind and serve the editor only.
  if (!(socketOwned && lsp)) {
    await face.start();
    if (foreground) console.error(`[code-auditor-daemon] serving ${projectRoot} on ${socketPath}`);
  }
  // Start the LSP message pump (handlers registered in the constructor) before
  // seeding so `initialize` is answered immediately even on a large corpus.
  if (lspFace) lspFace.start();
  await core.start();
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    process.exit(0);
  }
  if (opts.version) {
    process.stdout.write(`${PACKAGE_VERSION}\n`);
    process.exit(0);
  }
  await runDaemonForeground({
    projectRoot: opts.projectRoot,
    configName: opts.configName,
    idleTimeoutMs: opts.idleTimeoutMs,
    foreground: opts.foreground,
    lsp: opts.lsp,
    retry: opts.retry,
  });
}

// Run `main` only when this module is the actual entrypoint, never on import.
// The CLI's `daemon start --foreground` does `await import('./daemon/main.js')`
// to reach `runDaemonForeground`; without this guard the import's top-level
// `main()` would re-run `runDaemonForeground` on the CLI's own argv — a second
// daemon in the same process, a second lease, and a second seed.
//
// Compare realpaths, not string-built URLs (the same symlink defect the MCP
// server's `isMainModule` fixes — see mcp.ts): `import.meta.url` is
// symlink-resolved by Node, while `process.argv[1]` under a pnpm/npm `.bin`
// shim is the shim path. A naive URL comparison never matches on a symlinked
// install, so the published `code-auditor-daemon` bin boots to a silent exit
// and never answers `--version` / `--help`.
function isMainModule(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  main().catch((err) => {
    console.error('[code-auditor-daemon] fatal:', err);
    process.exit(1);
  });
}
