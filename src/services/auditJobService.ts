/**
 * DB-backed audit job model.
 *
 * A job is a view over a `findings_ledger_runs` row: `jobId` IS `run_id`, and
 * lifecycle state (`queued → running → completed/failed`, progress, error,
 * resultId) lives on the run row. There is no second job model and no
 * in-memory Map — this delegates to `ledger.ts`, so synchronous and detached
 * audits share one write path.
 *
 * The database handle is passed in explicitly (matching `ledger.ts`); callers
 * resolve the per-project DB via `CodeIndexDB.getInstance(undefined, projectRoot)`.
 */

import type { SqliteDatabase } from '../sqlite/types.js';
import {
  createLedgerRun,
  detectRunInput,
  getLedgerRun,
  patchLedgerRun,
  type LedgerRunDetail,
  type LedgerRunInput,
  type LedgerRunPatch,
  type LedgerRunStatus,
} from '../ledger.js';

/**
 * Lifecycle state of a background audit job started through `audit.start`.
 */
export type AuditJobStatus = 'queued' | 'running' | 'completed' | 'failed';

/**
 * Progress reported by a running background audit job: the current phase, a
 * message, and a current/total count.
 */
export interface AuditJobProgress {
  phase?: string;
  message?: string;
  current?: number;
  total?: number;
}

/**
 * The tracked state of one background audit job: its id, status, project path,
 * timestamps, progress, and the stored result id or error once it ends.
 */
export interface AuditJobRecord {
  jobId: string;
  status: AuditJobStatus;
  /** Resolved project path passed to audit.start */
  path: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** Same value as stored audit row id — use with `audit` tool as auditId */
  resultId?: string;
  error?: string;
  progress?: AuditJobProgress;
}

/** Optional creation metadata that maps onto the ledger run's input columns. */
export interface CreateAuditJobMeta {
  surface?: LedgerRunInput['surface'];
  scope?: string;
  command?: string;
}

// Package version — stamped into the build (see constants.ts), not read from
// package.json at runtime, so a stale binary reports the version it was built as.
import { PACKAGE_VERSION } from '../constants.js';
const TOOL_VERSION = PACKAGE_VERSION;

function toAuditJobRecord(detail: LedgerRunDetail): AuditJobRecord {
  let progress: AuditJobProgress | undefined;
  if (detail.progressJson) {
    try {
      progress = JSON.parse(detail.progressJson) as AuditJobProgress;
    } catch {
      progress = undefined;
    }
  }
  return {
    jobId: detail.runId,
    status: detail.status as AuditJobStatus,
    path: detail.projectRoot ?? detail.target ?? '',
    createdAt: detail.timestamp,
    ...(detail.startedAt ? { startedAt: detail.startedAt } : {}),
    ...(detail.finishedAt ? { finishedAt: detail.finishedAt } : {}),
    ...(detail.resultId ? { resultId: detail.resultId } : {}),
    ...(detail.error ? { error: detail.error } : {}),
    ...(progress ? { progress } : {}),
  };
}

/**
 * Create a queued audit job backed by a ledger run.
 *
 * @param db - The better-sqlite3 database handle.
 * @param projectRoot - The resolved project path for the job.
 * @param meta - Optional creation metadata (surface, scope, command).
 * @returns The created job record.
 */
export function createAuditJob(
  db: SqliteDatabase,
  projectRoot: string,
  meta: CreateAuditJobMeta = {},
): AuditJobRecord {
  const runInput = detectRunInput(
    meta.command ?? 'audit.start',
    meta.surface ?? 'mcp',
    meta.scope ?? 'all',
    projectRoot,
    TOOL_VERSION,
  );
  const runId = createLedgerRun(db, runInput, { status: 'queued', projectRoot });
  // getLedgerRun cannot miss a row we just created; the non-null assertion is safe.
  return toAuditJobRecord(getLedgerRun(db, runId)!);
}

/**
 * Fetch an audit job by run ID, translating the underlying ledger run to the job
 * shape.
 *
 * @param db - The better-sqlite3 database handle.
 * @param jobId - The job (run) ID to fetch.
 * @returns The job record, or undefined when the job is not found.
 */
export function getAuditJob(db: SqliteDatabase, jobId: string): AuditJobRecord | undefined {
  const detail = getLedgerRun(db, jobId);
  return detail ? toAuditJobRecord(detail) : undefined;
}

/**
 * Patch a job's lifecycle fields, delegating to the ledger run.
 *
 * @param db - The better-sqlite3 database handle.
 * @param jobId - The job (run) ID to patch.
 * @param patch - The job fields to update.
 * @returns The updated job record, or undefined when the job is not found.
 */
export function patchAuditJob(
  db: SqliteDatabase,
  jobId: string,
  patch: Partial<AuditJobRecord>,
): AuditJobRecord | undefined {
  if (!getLedgerRun(db, jobId)) return undefined;

  const ledgerPatch: LedgerRunPatch = {};
  if (patch.status !== undefined) ledgerPatch.status = patch.status as LedgerRunStatus;
  if (patch.startedAt !== undefined) ledgerPatch.startedAt = patch.startedAt ?? null;
  if (patch.finishedAt !== undefined) ledgerPatch.finishedAt = patch.finishedAt ?? null;
  if (patch.error !== undefined) ledgerPatch.error = patch.error ?? null;
  if (patch.resultId !== undefined) ledgerPatch.resultId = patch.resultId ?? null;
  if (patch.progress !== undefined) ledgerPatch.progressJson = JSON.stringify(patch.progress);

  patchLedgerRun(db, jobId, ledgerPatch);
  return getAuditJob(db, jobId);
}

/**
 * Patch a job's progress field; a no-op when the job is not found.
 *
 * @param db - The better-sqlite3 database handle.
 * @param jobId - The job (run) ID to patch.
 * @param progress - The progress payload to persist.
 */
export function setAuditJobProgress(db: SqliteDatabase, jobId: string, progress: AuditJobProgress): void {
  if (!getLedgerRun(db, jobId)) return;
  patchLedgerRun(db, jobId, { progressJson: JSON.stringify(progress) });
}
