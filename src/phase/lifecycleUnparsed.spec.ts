import { describe, it, expect } from 'vitest';
import { withholdLifecycleOverUnparsed, withholdUnknownOverUnparsedDdl, UNPARSED_STATEMENT_CAUSE, UNPARSED_DDL_CAUSE } from './lifecycleUnparsed.js';
import { unparsedCreateTables } from '../analyzers/universal/schema/migrations.js';
import type { Finding, SchemaDeclaration } from './types.js';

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

  it('an unparsed read is no evidence of a write: read-never-written stands', () => {
    const kept = finding('cross-domain/read-never-written', 'idea_reactions');
    const { findings } = withholdLifecycleOverUnparsed([kept], [unparsed('SELECT emoji, COUNT(*) FROM idea_reactions WHERE …')]);
    expect(findings).toEqual([kept]);
  });

  it('an unparsed read does withhold written-never-read', () => {
    const { findings } = withholdLifecycleOverUnparsed(
      [finding('cross-domain/written-never-read', 'notes')],
      [unparsed('SELECT title FROM notes WHERE …')],
    );
    expect(findings).toEqual([]);
  });

  it('a write keyword in a comment or a REPLACE() call is not a write', () => {
    const kept = finding('cross-domain/read-never-written', 'samples');
    const sql = "SELECT REPLACE(name, 'a', 'b') -- update this later\nFROM samples WHERE note <> 'insert into samples'";
    expect(withholdLifecycleOverUnparsed([kept], [unparsed(sql)]).findings).toEqual([kept]);
  });

  it('a schema-qualified, quoted write target counts', () => {
    const { findings } = withholdLifecycleOverUnparsed(
      [finding('cross-domain/read-never-written', 'Commodity_Ref')],
      [unparsed('COPY etl."commodity_ref" (id) FROM STDIN')],
    );
    expect(findings).toEqual([]);
  });

  it('DELETE FROM is a write, not a read', () => {
    const kept = finding('cross-domain/written-never-read', 'jobs');
    expect(withholdLifecycleOverUnparsed([kept], [unparsed('DELETE FROM jobs USING x WHERE …')]).findings).toEqual([kept]);
  });

  it('never touches another rule, even one naming the same table', () => {
    const other: Finding = { ...finding('unknown-table', 'gizmo_queue') };
    const { findings } = withholdLifecycleOverUnparsed([other], [unparsed('MERGE INTO gizmo_queue …')]);
    expect(findings).toEqual([other]);
  });
});

describe('unparsed CREATE TABLE', () => {
  it('lists a CREATE TABLE the dialect rejects, with its table and line, and not one that parses', () => {
    const sql = 'CREATE TABLE ok_table (id INT);\n\nCREATE TABLE wh.raw.bad_table (id INT) CLUSTER BY ??? WEIRD;\n';
    expect(unparsedCreateTables(sql, 'postgresql').map((u) => [u.table, u.line])).toEqual([['bad_table', 3]]);
    expect(unparsedCreateTables(sql, null)).toEqual([]);
  });

  it('withholds unknown-table on a table a rejected CREATE declares, and is loud either way', () => {
    const empty = { ops: [], tableColumns: {}, uniqueColumns: {}, primaryKeyColumns: {}, notNullColumns: {}, foreignKeys: {} };
    const decls: SchemaDeclaration[] = [
      { file: 'wh/a.sql', ...empty, unparsedCreates: [{ table: 'bad_table', line: 3, reason: 'syntax' }] },
      { file: 'wh/b.sql', ...empty, unparsedCreates: [{ table: 'lonely', line: 1, reason: 'syntax' }] },
    ];
    const f = (symbol: string): Finding => ({ ruleId: 'unknown-table', severity: 'critical', message: 'm', file: 'q.go', line: 9, symbol } as Finding);
    const { findings, diagnostics } = withholdUnknownOverUnparsedDdl([f('BAD_TABLE'), f('other')], decls);
    expect(findings.map((x) => x.symbol)).toEqual(['other']);
    expect(diagnostics.map((d) => [d.file, d.line, d.details?.cause, (d.details?.withheldAt as unknown[] | undefined)?.length ?? 0]))
      .toEqual([['wh/a.sql', 3, UNPARSED_DDL_CAUSE, 1], ['wh/b.sql', 1, UNPARSED_DDL_CAUSE, 0]]);
  });
});
