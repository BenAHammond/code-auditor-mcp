import { describe, it, expect } from 'vitest';
import { parseSql, renderBarePlaceholders } from './sqlAst.js';

describe('bare ? placeholders parse under every dialect', () => {
  it.each([
    'SELECT id FROM users WHERE ?',
    'SELECT id FROM users WHERE id = ? AND org_id = ?',
    'UPDATE t SET a = ? WHERE id = ?',
    'INSERT INTO t (a, b) VALUES (?, ?)',
    'SELECT id FROM users WHERE id IN (?, ?) ORDER BY name LIMIT ?',
  ])('%s', (sql) => {
    for (const d of ['sqlite', 'mysql', 'postgresql'] as const) expect(parseSql(sql, d).ok, `${d}`).toBe(true);
  });

  it('leaves PostgreSQL JSONB ? operators and quoted ? alone', () => {
    expect(renderBarePlaceholders(`SELECT 1 FROM t WHERE data ? 'k' AND tags ?| array['a'] AND x = '?'`, 'postgresql'))
      .toBe(`SELECT 1 FROM t WHERE data ? 'k' AND tags ?| array['a'] AND x = '?'`);
  });

  it('numbers value-position placeholders for PostgreSQL and leaves sqlite untouched', () => {
    expect(renderBarePlaceholders('SELECT 1 FROM t WHERE a = ? AND b = ?', 'postgresql')).toBe('SELECT 1 FROM t WHERE a = :p1 AND b = :p2');
    expect(renderBarePlaceholders('SELECT 1 FROM t WHERE a = ?', 'sqlite')).toBe('SELECT 1 FROM t WHERE a = ?');
  });
});
