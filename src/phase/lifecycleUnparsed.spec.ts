import { describe, it, expect } from 'vitest';
import { withholdLifecycleOverUnparsed, UNPARSED_STATEMENT_CAUSE } from './lifecycleUnparsed.js';
import type { Finding } from './types.js';

const finding = (ruleId: string, table: string): Finding => ({
  ruleId: ruleId as Finding['ruleId'],
  severity: 'severe',
  message: `Table '${table}' …`,
  file: '/p/read.go',
  line: 3,
  details: { table },
});

const unparsed = (sqlText: string) => ({
  sqlText,
  location: { line: 9, column: 1 },
  reason: 'Expected …',
  kind: 'parse-failure' as const,
  file: '/p/write.go',
});

describe('withholdLifecycleOverUnparsed', () => {
  it('withholds a lifecycle finding whose table an unparsed statement names, and says why', () => {
    const { findings, diagnostics } = withholdLifecycleOverUnparsed(
      [finding('cross-domain/read-never-written', 'gizmo_queue')],
      [unparsed('MERGE INTO Gizmo_Queue q USING …')],
    );
    expect(findings).toEqual([]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      kind: 'cannot-fire',
      file: '/p/write.go',
      line: 9,
      details: { table: 'gizmo_queue', cause: UNPARSED_STATEMENT_CAUSE, affectedRules: ['cross-domain/read-never-written'] },
    });
  });

  it('keeps a finding whose table no unparsed statement names as a whole word', () => {
    const kept = finding('cross-domain/written-never-read', 'gizmo');
    const { findings, diagnostics } = withholdLifecycleOverUnparsed([kept], [unparsed('MERGE INTO gizmo_queue q USING …')]);
    expect(findings).toEqual([kept]);
    expect(diagnostics).toEqual([]);
  });

  it('never touches another rule, even one naming the same table', () => {
    const other: Finding = { ...finding('unknown-table', 'gizmo_queue') };
    const { findings } = withholdLifecycleOverUnparsed([other], [unparsed('MERGE INTO gizmo_queue …')]);
    expect(findings).toEqual([other]);
  });
});
