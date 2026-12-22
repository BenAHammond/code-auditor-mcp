/**
 * Spec-55 R5 — `complex-query` is about a join-heavy query, not a subquery.
 *
 * The external audit (code-audit-false-positives.md §1.6) flagged four findings
 * — a window function (`PERCENT_RANK() OVER (…)`), a `NOT IN` subquery, an
 * `EXISTS` subquery, and a correlated `COUNT(*)` subquery — as false positives:
 * these are "SQL-in-SQLite-complexity, not real complexity". A subquery (indexed
 * `EXISTS`, `NOT IN`, correlated `COUNT(*)`) or a window function is an ordinary,
 * well-optimized D1 idiom; it is not a defect.
 *
 * The honest contract: `complex-query` fires only on a genuinely join-heavy query
 * (more than `joinedTableCount` tables, default 4). A subquery alone no longer
 * counts. This supersedes the Spec-49 "subquery OR many tables" contract.
 *
 * These tests run the real `UniversalDataAccessAnalyzer` via `analyzeAST`.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initParsers, initializeLanguages } from '../languages/index.js';
import { runDataAccessSlice } from '../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

async function complexQueryViolations(code: string, name: string): Promise<any[]> {
  const fresh = await runDataAccessSlice([{ path: `${name}.ts`, content: code }], undefined, 'sqlite');
  return fresh.filter((f) => f.ruleId === 'complex-query');
}

/** A 6-way join — complex by table count. */
const MANY_TABLES = `const db: D1Database = getDb();
export function report() {
  return db.query("SELECT * FROM users JOIN orders JOIN products JOIN categories JOIN inventory JOIN shipments");
}
`;

/** A subquery with only two tables — an ordinary SQLite idiom, NOT complex. */
const SUBQUERY_FEW_TABLES = `const db: D1Database = getDb();
export function subquery() {
  return db.query("SELECT * FROM users WHERE id IN (SELECT user_id FROM orders)");
}
`;

/** An EXISTS subquery — the report's §1.6 example, NOT complex. */
const EXISTS_SUBQUERY = `const db: D1Database = getDb();
export function stale() {
  return db.query("SELECT q.id FROM questions q WHERE EXISTS (SELECT 1 FROM answers a WHERE a.q = q.id)");
}
`;

/** A simple single-table query — not complex under any contract. */
const SIMPLE = `const db: D1Database = getDb();
export function count() {
  return db.query("SELECT COUNT(*) FROM users WHERE active = ?");
}
`;

describe('complex-query — a join-heavy query, not a subquery', () => {
  it('flags a 6-table join (positive)', async () => {
    const vs = await complexQueryViolations(MANY_TABLES, 'many-tables');
    expect(vs.length).toBeGreaterThanOrEqual(1);
  });

  it('does NOT flag a subquery with only two tables (was a false positive)', async () => {
    const vs = await complexQueryViolations(SUBQUERY_FEW_TABLES, 'subquery-few');
    expect(vs).toHaveLength(0);
  });

  it('does NOT flag an EXISTS subquery (report §1.6 example)', async () => {
    const vs = await complexQueryViolations(EXISTS_SUBQUERY, 'exists-subquery');
    expect(vs).toHaveLength(0);
  });

  it('does NOT flag a simple single-table query (near-miss)', async () => {
    const vs = await complexQueryViolations(SIMPLE, 'simple');
    expect(vs).toHaveLength(0);
  });
});

/** Ten single-table counts joined by UNION ALL — ten blocks, no join. */
const UNION_OF_COUNTS = `const db: D1Database = getDb();
export function copies() {
  return db.query("${Array.from({ length: 10 }, (_, i) => `SELECT 't${i}', COUNT(*) FROM t${i} WHERE id = ?`).join(' UNION ALL ')}");
}
`;

/** Five independent scalar counts — five subqueries, no join. */
const SCALAR_COUNTS = `const db: D1Database = getDb();
export function progress() {
  return db.query("SELECT ${['a', 'b', 'c', 'd', 'e'].map((t) => `(SELECT count(*) FROM ${t} WHERE id = ?)`).join(', ')}");
}
`;

/** Five tables in one FROM/JOIN list. */
const FIVE_JOINED = `const db: D1Database = getDb();
export function working() {
  return db.query("SELECT a.x FROM a LEFT JOIN b ON b.id = a.id LEFT JOIN c ON c.id = a.id LEFT JOIN d ON d.id = a.id LEFT JOIN e ON e.id = a.id");
}
`;

describe('complex-query — tables joined in one query block, not tables named anywhere', () => {
  it('does not report a UNION ALL of single-table counts', async () => {
    expect(await complexQueryViolations(UNION_OF_COUNTS, 'unionCounts')).toEqual([]);
  });

  it('does not report a SELECT of independent scalar subqueries', async () => {
    expect(await complexQueryViolations(SCALAR_COUNTS, 'scalarCounts')).toEqual([]);
  });

  it('reports five tables in one FROM/JOIN list, with the count, the limit and what to do', async () => {
    const [f] = await complexQueryViolations(FIVE_JOINED, 'fiveJoined');
    expect(f.message).toBe('Query joins 5 tables in one query, more than the limit of 4.');
    expect(f.suggestion).toContain('Check that each joined table is needed');
    expect(f.suggestion).toContain('move it into a view');
  });

  it('says how many distinct tables a self-join uses', async () => {
    const SELF_JOIN = `const db: D1Database = getDb();
export function duo() {
  return db.query("SELECT d.id FROM duo d JOIN heroes ha ON ha.id = d.a JOIN heroes hb ON hb.id = d.b JOIN builds ba ON ba.id = d.x JOIN builds bb ON bb.id = d.y");
}
`;
    const [f] = await complexQueryViolations(SELF_JOIN, 'selfJoin');
    expect(f.message).toBe('Query joins 5 relations (3 distinct tables) in one query, more than the limit of 4.');
  });
});
