/**
 * too-many-queries tells the agent where the queries are and what to do: split
 * the function by step (passing the transaction), join dependent lookups, or
 * dismiss a coherent unit with a reason.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../../languages/index.js';
import { runQuerySitesSlice } from '../runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('too-many-queries names the query lines and a fix', () => {
  it('lists each query line and the split / join / dismiss advice', async () => {
    const content = [
      'const db: D1Database = getDb();',
      '',
      'export function intake(id) {',
      '  db.query("SELECT 1 FROM a WHERE id = ?", [id]);',
      '  db.query("SELECT 1 FROM b WHERE id = ?", [id]);',
      '  db.query("INSERT INTO c (id) VALUES (?)", [id]);',
      '}',
    ].join('\n');
    const found = (await runQuerySitesSlice([{ path: '/p/src/intake.ts', content }], { maxQueriesPerFunction: 2 }, 'sqlite'))
      .filter((f) => f.ruleId === 'too-many-queries');
    expect(found).toHaveLength(1);
    expect(found[0].message).toBe("Function 'intake' has 3 queries, exceeding the maximum of 2 (lines 4, 5 and 6).");
    expect(found[0].suggestion).toContain("Split 'intake' by step");
    expect(found[0].suggestion).toContain('pass the transaction to them');
    expect(found[0].suggestion).toContain('dismiss this finding with that reason');
  });
});
