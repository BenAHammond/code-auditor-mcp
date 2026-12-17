/**
 * A standalone SQL keyword is a query only when it begins a statement: SELECT
 * reads FROM a table, UPDATE names one then SET. UI text, JSX tag names and
 * identifiers that contain a keyword are not queries.
 */
import { describe, it, expect } from 'vitest';
import { countQueries } from './codeAnalysis.js';

describe('standalone SQL keywords', () => {
  it.each([
    ['a JSX tag', '<Select value={v}>{opts}</Select>'],
    ['an identifier containing the keyword', "import { FilterSelect } from './FilterSelect';"],
    ['UI text in a string', "<SelectValue placeholder=\"Select a role\" />"],
    ['UI text that parses as SQL', "const label = 'Select status';"],
    ['a button label', "{isEdit ? 'Update User' : 'Create User'}"],
    ['JSX text', '<label>Select Commodity</label>'],
    ['a handler name', 'onUpdate(value); setSelected(x);'],
    ['a foreign-key clause', "const fk = 'ON UPDATE NO ACTION';"],
    ['a test title', "it('update columns undefined values', () => {});"],
    ['a lower-case test title that names a select', "it('select with mixed pure column and alias pair', () => {});"],
  ])('%s is not a query', (_name, text) => {
    expect(countQueries(text)).toBe(0);
  });

  it.each([
    ['SELECT … FROM in a string', "const q = 'SELECT id FROM users WHERE id = ?';", 1],
    ['lower-case select over lines', 'const q = `select id\n  from users`;', 1],
    ['a quoted identifier inside a template', 'const q = `SELECT "id" FROM "users"`;', 1],
    ['an interpolated column list', 'const q = `SELECT ${cols} FROM users`;', 1],
    ['UPDATE … SET', "const q = 'UPDATE users SET name = ? WHERE id = ?';", 1],
    ['UPDATE with an interpolated table', 'const q = `UPDATE ${table} SET icon_url = ? WHERE id = ?`;', 1],
    ['INSERT INTO and DELETE FROM', "const a = 'INSERT INTO t (a) VALUES (1)'; const b = 'DELETE FROM t';", 2],
    ['a statement mid-literal with backtick identifiers', "const q = 'delete from t; select `last_name` from `accounts` where `n` > 1';", 2],
    ['a union is one statement', "const q = 'select * from t union all select * from u union (select * from v)';", 1],
    ['CTE bodies and a derived table are one statement', 'const q = `WITH a AS (\n  SELECT x FROM t WHERE y > 0\n), b AS (SELECT 1)\nSELECT * FROM a, (SELECT 2) AS c`;', 1],
    ['escaped quotes inside a double-quoted string', 'const q = "select \\"foo\\" as \\"baz\\" from \\"users\\"";', 1],
    ['an interpolation mid-literal', 'const q = `DELETE FROM t; SELECT ${cols} FROM x`;', 2],
    ['a select with no table, written as SQL', "const q = 'select 1';", 1],
    ['a select of a server function', "const q = 'SELECT version()';", 1],
    ['a select ending mid-literal before more code', "const t = { sql: 'set nocount on; select @@rowcount', bindings: [] };", 1],
  ])('%s is a query', (_name, text, n) => {
    expect(countQueries(text)).toBe(n);
  });
});
