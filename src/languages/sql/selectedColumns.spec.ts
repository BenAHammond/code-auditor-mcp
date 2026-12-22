/** selectedColumns: the plain columns a SELECT returns. */
import { describe, it, expect } from 'vitest';
import { parseSql, selectedColumns, DEFAULT_SQL_DIALECT } from './sqlAst.js';

/** The selected columns of one statement. */
function selected(sql: string): string[] {
  const parsed = parseSql(sql, DEFAULT_SQL_DIALECT);
  if (!parsed.ok) throw new Error(`could not parse: ${sql}`);
  return [...selectedColumns(parsed.ast)].sort();
}

describe('selectedColumns', () => {
  it('reads plain and table-qualified columns, lowercased', () => {
    expect(selected('SELECT Tenant_ID, s.har FROM snapshots s WHERE updated_at < $1')).toEqual(['har', 'tenant_id']);
  });

  it('leaves out aggregates, expressions and *', () => {
    expect(selected('SELECT count(*), lower(name), * FROM users')).toEqual([]);
  });

  it('is empty for a write', () => {
    expect(selected('DELETE FROM snapshots WHERE updated_at < $1')).toEqual([]);
  });
});
