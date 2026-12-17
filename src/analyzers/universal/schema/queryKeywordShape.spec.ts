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
  ])('%s is not a query', (_name, text) => {
    expect(countQueries(text)).toBe(0);
  });

  it.each([
    ['SELECT … FROM in a string', "const q = 'SELECT id FROM users WHERE id = ?';", 1],
    ['lower-case select over lines', 'const q = `select id\n  from users`;', 1],
    ['a quoted identifier inside a template', 'const q = `SELECT "id" FROM "users"`;', 1],
    ['an interpolated column list', 'const q = `SELECT ${cols} FROM users`;', 1],
    ['UPDATE … SET', "const q = 'UPDATE users SET name = ? WHERE id = ?';", 1],
    ['INSERT INTO and DELETE FROM', "const a = 'INSERT INTO t (a) VALUES (1)'; const b = 'DELETE FROM t';", 2],
  ])('%s is a query', (_name, text, n) => {
    expect(countQueries(text)).toBe(n);
  });
});
