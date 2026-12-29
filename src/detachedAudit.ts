/**
 * Start a detached audit job (Spec 41 `audit --detach`): a child process that
 * outlives the CLI and records progress in the ledger. Tests replace this
 * module (test/hermetic/setup.ts) with an in-process, un-awaited runAuditJob.
 */
import { spawn } from 'node:child_process';
import { resolveJobRunnerEntrypoint } from './mcpAuditJobs.js';

/**
 * What a detached audit job's child process is started with: the job ID, its serialized
 * arguments and defaults, and the log file descriptor for its stderr.
 */
export interface DetachedAuditLaunch {
  jobId: string;
  /** JSON of the job's audit arguments. */
  argsJson: string;
  /** JSON of the job's defaults. */
  defaultsJson: string;
  /** File descriptor the child's stderr is appended to. */
  logFd: number;
}

/**
 * Spawn the detached job runner and let the CLI exit without waiting for it.
 * @param launch - The job id, its arguments, and the log descriptor.
 * @returns Nothing once spawned; tests replace it with an in-process run they can await.
 */
export function launchDetachedAudit(launch: DetachedAuditLaunch): void | Promise<void> {
  // `spawn` + no IPC channel: `fork()` establishes an IPC channel, and `unref()`
  // does NOT let the parent exit while that channel is open (Node: "unless there
  // is an established IPC channel"). The runner talks to the ledger through the
  // DB, never back to the parent, so there is no channel to keep — and without
  // one the parent exits immediately, keeping `--detach` sub-second.
  const child = spawn(process.execPath, [resolveJobRunnerEntrypoint(), launch.jobId, launch.argsJson, launch.defaultsJson], {
    detached: true,
    stdio: ['ignore', 'ignore', launch.logFd],
    env: process.env,
  });
  child.unref();
}
