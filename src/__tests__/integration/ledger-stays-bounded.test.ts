/**
 * The findings ledger records every audit's full finding list, edit-hook runs
 * included. It must stay bounded: each write keeps only the newest
 * DEFAULT_LEDGER_RUNS_KEPT runs of the project, and their findings go with
 * the pruned runs. Runs record the audited root, and `jobs --prune` also
 * reaches runs written before they did (empty root, matched by target).
 *
 * Integration suite — the real index schema on the in-memory overlay, and the
 * CLI in process.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { rm } from 'fs/promises';
import { CodeIndexDB } from '../../codeIndexDB.js';
import { writeAuditToLedger, listLedgerRuns } from '../../ledger.js';
import { DEFAULT_LEDGER_RUNS_KEPT } from '../../config/defaults.js';
import type { Violation } from '../../types.js';
import { writeProject } from '../../../test/hermetic/audit.js';
import { runCliInProcess } from '../../../test/hermetic/cli.js';

const roots: string[] = [];
afterEach(async () => {
  for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true });
});

/** A project with an initialized index; returns its root and raw database. */
async function indexedProject() {
  const root = await writeProject({ 'src/a.ts': 'export const a = 1;\n' }, 'ca-ledger-');
  roots.push(root);
  const index = CodeIndexDB.getInstance(undefined, root);
  await index.initialize();
  return { root, db: index.rawDb };
}

/** Two findings, so a run's finding rows are countable. */
function findings(n: number): Violation[] {
  return [1, 2].map((line) => ({
    file: 'src/a.ts', line, severity: 'high', rule: 'function-size', analyzer: 'solid', message: `run ${n} finding ${line}`,
  } as Violation));
}

/** Write one audit run for `root`. */
function audit(db: ReturnType<typeof Object>, root: string, n: number): void {
  writeAuditToLedger(
    db as never,
    { gitDirty: false, toolVersion: 'test', command: 'changed', surface: 'hook', scope: 'files:1', target: root },
    findings(n),
    1,
    0,
  );
}

describe('the findings ledger stays bounded', () => {
  it('keeps the newest runs, drops older runs with their findings, and records the root', async () => {
    const { root, db } = await indexedProject();
    const total = DEFAULT_LEDGER_RUNS_KEPT + 3;
    for (let n = 0; n < total; n++) audit(db, root, n);

    const runs = listLedgerRuns(db as never, root);
    expect(runs).toHaveLength(DEFAULT_LEDGER_RUNS_KEPT);
    expect(runs.every((r) => r.projectRoot === root)).toBe(true);

    const rows = (db as any).prepare('SELECT COUNT(*) AS n FROM findings_ledger_findings').get().n;
    expect(rows).toBe(DEFAULT_LEDGER_RUNS_KEPT * 2);
    const oldest = (db as any).prepare("SELECT COUNT(*) AS n FROM findings_ledger_findings WHERE message LIKE 'run 0 %'").get().n;
    expect(oldest).toBe(0);
  }, 60_000);

  it('runs written in the same millisecond keep their write order: the oldest are pruned', async () => {
    const { root, db } = await indexedProject();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-27T00:00:00.000Z'));
    try {
      for (let n = 0; n < DEFAULT_LEDGER_RUNS_KEPT + 3; n++) audit(db, root, n);
    } finally {
      vi.useRealTimers();
    }
    const kept = (db as any).prepare("SELECT DISTINCT message FROM findings_ledger_findings WHERE message LIKE '% finding 1'").all()
      .map((r: { message: string }) => Number(/^run (\d+) /.exec(r.message)![1])).sort((a: number, b: number) => a - b);
    expect(kept).toEqual(Array.from({ length: DEFAULT_LEDGER_RUNS_KEPT }, (_, i) => i + 3));
  }, 60_000);

  it('jobs --prune reaches runs written with no project root', async () => {
    const { root, db } = await indexedProject();
    (db as any).prepare(`
      INSERT INTO findings_ledger_runs (run_id, timestamp, git_dirty, tool_version, command, surface, scope, target, duration_ms, exit_status)
      VALUES ('old-run', '2026-01-01T00:00:00.000Z', 0, '5.3.3', 'changed', 'hook', 'files:1', ?, 1, 0)
    `).run(root);
    audit(db, root, 1);

    const pruned = await runCliInProcess(['jobs', '--prune', '--keep', '1', '-p', root], { cwd: root, env: { CODE_AUDITOR_TELEMETRY: '0' } });
    expect(pruned.exitCode).toBe(0);
    const left = (db as any).prepare('SELECT run_id FROM findings_ledger_runs').all().map((r: { run_id: string }) => r.run_id);
    expect(left).not.toContain('old-run');
    expect(left).toHaveLength(1);
  }, 60_000);
});
