/**
 * Spec 49 Session 18 — `sql-injection` (row 71).
 *
 * The ledger gap: the message "Potential SQL injection via string interpolation
 * in {method}" overclaims in three ways — (1) the regex also fires on `+`
 * concatenation, not only interpolation; (2) the emitted message carries no
 * method name; (3) "SQL injection" asserts a taint the safety hatch never
 * establishes (it clears provably-safe literals, but never proves the remainder
 * is attacker-controlled).
 *
 * Honest resolution: the rule detects *dynamic SQL string construction* at
 * `query()`/`execute()` call sites — the injection vector, not the injection.
 * It is renamed `dynamic-sql-construction`; the message names the enclosing
 * function and says "interpolation or concatenation". Taint (is this actually
 * injection) is out of scope here and is covered taint-aware by
 * `sql-injection-risk` in the data-access analyzer.
 *
 * Three TDD tests pin this through the exported `checkSQLInjection`:
 *   - positive: `query("… " + id)` concatenation fires.
 *   - near-miss: parameterized `query("… ?", [id])` does NOT fire.
 *   - inverse near-miss: `query(\`… ${id}\`)` template interpolation fires.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../../../languages/index.js';
import { parseFile } from '../../../languages/adapterBridge.js';
import type { LanguageAdapter } from '../../../languages/types.js';
import { checkSQLInjection } from './codeAnalysis.js';
import type { Violation } from '../../../types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

function run(source: string): Violation[] {
  const filePath = '/t/sql-injection-test.ts';
  const adapter: LanguageAdapter = LanguageRegistry.getInstance().getAdapterForFile(filePath)!;
  const ast = parseFile(filePath, source)!;
  return checkSQLInjection(ast, adapter, source);
}

const CONCAT_SOURCE = `
async function search(id: string) {
  return db.query("SELECT * FROM t WHERE id = " + id);
}
`;

const PARAMETERIZED_SOURCE = `
async function search(id: string) {
  return db.query("SELECT * FROM t WHERE id = ?", [id]);
}
`;

const TEMPLATE_SOURCE = `
async function search(id: string) {
  return db.query(\`SELECT * FROM t WHERE id = \${id}\`);
}
`;

describe('dynamic-sql-construction (renamed from sql-injection)', () => {
  it('positive — string concatenation in query() fires under the honest rule ID', () => {
    const violations = run(CONCAT_SOURCE);
    expect(violations.length).toBe(1);
    expect(violations[0].rule).toBe('dynamic-sql-construction');
    expect(violations[0].message).toContain('concatenation');
    expect(violations[0].message).toContain('search'); // method name no longer omitted
  });

  it('near-miss — a parameterized query() does NOT fire', () => {
    expect(run(PARAMETERIZED_SOURCE).length).toBe(0);
  });

  it('inverse near-miss — template interpolation in query() fires (message says interpolation)', () => {
    const violations = run(TEMPLATE_SOURCE);
    expect(violations.length).toBe(1);
    expect(violations[0].rule).toBe('dynamic-sql-construction');
    expect(violations[0].message).toContain('interpolation');
  });

  it('near-miss — query() written inside a string literal or comment is text, not a call', () => {
    const source = `
// db.query("SELECT * FROM t WHERE id = " + id) is what not to write.
export const SAMPLES = [
  { code: 'db.query("SELECT * FROM users WHERE id = " + userId)' },
  { code: \`db.execute("DELETE FROM t WHERE id = " + id)\` },
];
`;
    expect(run(source)).toEqual([]);
  });

  it('positive — a call inside a template substitution is still code', () => {
    const source = 'async function f(id: string) {\n  return `${await db.query("SELECT * FROM t WHERE id = " + id)}`;\n}\n';
    expect(run(source).map((v) => v.rule)).toEqual(['dynamic-sql-construction']);
  });
});

describe('dynamic-sql-construction — the message names the unproven value (Go)', () => {
  function runGo(source: string): Violation[] {
    const filePath = '/t/store.go';
    const adapter: LanguageAdapter = LanguageRegistry.getInstance().getAdapterForFile(filePath)!;
    return checkSQLInjection(parseFile(filePath, source)!, adapter, source);
  }

  it('names a concatenated parameter and says what proves it safe', () => {
    const [v] = runGo([
      'package store',
      'import ("context"; "database/sql")',
      'func describe(ctx context.Context, db *sql.DB, table string) error {',
      '\t_, err := db.QueryContext(ctx, "DESCRIBE TABLE "+table)',
      '\treturn err',
      '}',
    ].join('\n'));
    expect(v.message).toContain('is built from `table`, which could not be proven to carry no caller value');
    expect(v.message).toContain('pass it as a query parameter');
    expect(v.message).toContain('fixed list of allowed names');
  });

  it('names only the non-numeric Sprintf values', () => {
    const [v] = runGo([
      'package store',
      'import ("context"; "database/sql"; "fmt")',
      'func remove(ctx context.Context, db *sql.DB, stage, key string, n int) error {',
      '\t_, err := db.QueryContext(ctx, fmt.Sprintf("REMOVE @%s/%s LIMIT %d", stage, key, n))',
      '\treturn err',
      '}',
    ].join('\n'));
    expect(v.message).toContain('is built from `stage` and `key`, which');
    expect(v.message).not.toContain('`n`');
  });
});
