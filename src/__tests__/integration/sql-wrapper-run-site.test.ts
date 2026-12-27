/**
 * sql-injection-risk through a same-project wrapper names both places: the
 * line where the caller passes the spliced SQL, and the wrapper's file:line
 * where it runs. Lua and Go wrappers are joined by one resolver, so their
 * findings have the same shape.
 *
 * Integration suite: the real runAudit over an in-memory project.
 */
import { describe, it, expect } from 'vitest';
import { auditFiles } from '../../../test/hermetic/audit.js';

/** The sql-injection-risk messages for `file`, with their lines. */
async function injections(files: Record<string, string>, file: string): Promise<string[]> {
  const { findings } = await auditFiles(files);
  return findings('sql-injection-risk').filter((f) => f.file.endsWith(file)).map((f) => `${f.line}: ${f.message}`);
}

describe('sql-injection-risk through a wrapper', () => {
  it('Lua: names the call line and the wrapper line where the SQL runs', async () => {
    const found = await injections({
      'db.lua': 'local M = {}\n\nfunction M.run(sql)\n  return M.conn:query(sql)\nend\n\nreturn M\n',
      'users.lua': 'local db = require("db")\n\nlocal function find_user(name)\n  local sql = "SELECT * FROM users WHERE name = \'" .. name .. "\'"\n  return db.run(sql)\nend\n\nreturn find_user\n',
    }, 'users.lua');
    expect(found).toEqual([
      '4: Potential SQL injection risk in run (the SQL built here is passed at line 5 and runs at db.lua:4). Use parameterized queries.',
    ]);
  });

  it('Go: the same shape', async () => {
    const found = await injections({
      'go.mod': 'module store\n\ngo 1.22\n',
      'db.go': 'package store\n\nimport "database/sql"\n\nvar db *sql.DB\n\n// run executes a statement.\nfunc run(q string) error {\n\t_, err := db.Exec(q)\n\treturn err\n}\n',
      'users.go': 'package store\n\n// DeleteUser deletes a user by name.\nfunc DeleteUser(name string) error {\n\tq := "DELETE FROM users WHERE name = \'" + name + "\'"\n\treturn run(q)\n}\n',
    }, 'users.go');
    expect(found).toEqual([
      '5: Potential SQL injection risk in run (the SQL built here is passed at line 6 and runs at db.go:9). Use parameterized queries.',
    ]);
  });
});
