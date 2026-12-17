/**
 * Spec 68 §3.2 — the migrated `loop-query` rule, pinned against the golden
 * reference.
 *
 * `loop-query` is the one data-access rule that reads loop *structure* (N+1), not
 * a resolved-call fact — so it is served by the new `loop-queries` fact, not
 * `data-access-calls`. This test originally ran BOTH paths — the still-live
 * `analyzeWithFacts` (which then called `checkLoopQueries`) and the new
 * `runLoopQueriesSlice` — and asserted the identity multiset (file, line,
 * column, rule, severity) was equal and non-empty. The old path is now deleted
 * (§15), so this test asserts the migrated slice directly.
 *
 * The load-bearing properties are the pre-computations the producer performs
 * where the AST lived, and which `analyze` must reproduce without a tree:
 *   - the anchor is the *resolved* query-call callee (the `db` receiver), not the
 *     raw node — so the caret lands on `db`, not `await` (Spec 63);
 *   - one finding per *loop*, not per query (defect #51) — a loop issuing two
 *     queries is still one finding, keyed on the loop's start offset;
 *   - nested-loop depth is attributed into the message (`(nested N levels deep)`).
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runLoopQueriesSlice } from '../phase/runner.js';
import { loopQueryRules } from '../phase/rules/dataAccess.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** The identity tuple a parity test pins — file, line, column, rule, severity. */
function key(f: { file: string; line?: number; column?: number; rule: string; severity: string }): string {
  return `${f.file}:${f.line ?? 0}:${f.column ?? 0}:${f.rule}:${f.severity}`;
}

/** Run the migrated slice, returning the identity multiset and the raw findings. */
async function slice(source: string) {
  const fresh = await runLoopQueriesSlice([{ path: 'parity.ts', content: source }], undefined, 'sqlite');
  const nu = fresh
    .filter((f) => f.ruleId === 'loop-query')
    .map((f) => key({ file: f.file, line: f.line, column: f.column, rule: f.ruleId, severity: f.severity }))
    .sort();

  return { nu, fresh };
}

describe('Spec 68 loop-query parity (migrated analyze(ctx) === golden reference)', () => {
  it('covers exactly the one loop-query rule', () => {
    expect(loopQueryRules.map((r) => r.id)).toEqual(['loop-query']);
  });

  it('a plain N+1 fires once, anchored at the query receiver, with the loop line', async () => {
    const source = [
      "const db: D1Database = getDb();",
      '',
      'export function load(ids) {',
      '  for (const id of ids) {',
      '    db.query("SELECT * FROM users WHERE id = ?", [id]);',
      '  }',
      '}',
    ].join('\n');
    const { nu, fresh } = await slice(source);
    expect(nu.length).toBe(1);
    const f = fresh.filter((x) => x.ruleId === 'loop-query')[0];
    expect(f).toMatchObject({
      line: 5,
      column: 5, // `db` receiver, 1-based
      severity: 'severe',
      message: 'Database query inside loop (loop at line 4). ' +
        'This may cause N+1 performance issues. Consider batching queries or using a join.',
    });
    expect(f.symbol).toBeTruthy();
  });

  it('a loop issuing two queries still fires once (one finding per loop)', async () => {
    const source = [
      "const db: D1Database = getDb();",
      '',
      'export function load(ids) {',
      '  for (const id of ids) {',
      '    db.query("SELECT * FROM users WHERE id = ?", [id]);',
      '    db.query("SELECT * FROM orders WHERE user_id = ?", [id]);',
      '  }',
      '}',
    ].join('\n');
    const { nu } = await slice(source);
    expect(nu.length).toBe(1);
  });

  it('two separate loops fire twice', async () => {
    const source = [
      "const db: D1Database = getDb();",
      '',
      'export function load(ids) {',
      '  for (const id of ids) {',
      '    db.query("SELECT * FROM users WHERE id = ?", [id]);',
      '  }',
      '  for (const id of ids) {',
      '    db.query("SELECT * FROM orders WHERE user_id = ?", [id]);',
      '  }',
      '}',
    ].join('\n');
    const { nu } = await slice(source);
    expect(nu.length).toBe(2);
  });

  it('a nested loop attributes depth into the message', async () => {
    const source = [
      "const db: D1Database = getDb();",
      '',
      'export function load(groups) {',
      '  for (const g of groups) {',
      '    for (const id of g.ids) {',
      '      db.query("SELECT * FROM users WHERE id = ?", [id]);',
      '    }',
      '  }',
      '}',
    ].join('\n');
    const { nu, fresh } = await slice(source);
    expect(nu.length).toBe(1);
    const f = fresh.filter((x) => x.ruleId === 'loop-query')[0];
    expect(f.message).toContain('(nested 2 levels deep)');
  });

  it('a loop with no DB call does not fire', async () => {
    const source = [
      "const db: D1Database = getDb();",
      '',
      'export function sum(ids) {',
      '  let total = 0;',
      '  for (const id of ids) {',
      '    total += id;',
      '  }',
      '  return total;',
      '}',
    ].join('\n');
    const { nu } = await slice(source);
    expect(nu).toEqual([]);
  });
});

describe('a loop over a collection literal runs a fixed number of times', () => {
  const lines = (...body: string[]) => ['const db: D1Database = getDb();', '', ...body].join('\n');

  it('for…of and .forEach over an array literal are not N+1', async () => {
    const { nu } = await slice(lines(
      'export function roles() {',
      "  for (const role of ['owner', 'runtime']) {",
      '    db.query("SELECT 1 FROM roles WHERE name = ?", [role]);',
      '  }',
      "  ['a', 'b'].forEach((k) => db.query('SELECT 1 FROM keys WHERE k = ?', [k]));",
      '}',
    ));
    expect(nu).toEqual([]);
  });

  it('a data-driven loop around it still is', async () => {
    const { nu } = await slice(lines(
      'export function roles(orgs) {',
      '  for (const org of orgs) {',
      "    for (const role of ['owner', 'runtime']) {",
      '      db.query("SELECT 1 FROM roles WHERE org = ? AND name = ?", [org, role]);',
      '    }',
      '  }',
      '}',
    ));
    expect(nu).toHaveLength(1);
  });
});

describe('a Go name resolves in the function that binds it', () => {
  const cache = [
    'func clearCache(db map[string]string) {',
    '\tfor k := range db {',
    '\t\tdelete(db, k)',
    '\t}',
    '}',
  ];
  const purge = [
    'func purgeTables(ctx context.Context, db *sql.DB, tables []string, id string) {',
    '\tfor _, t := range tables {',
    '\t\tdb.ExecContext(ctx, "DELETE FROM "+t+" WHERE id = $1", id)',
    '\t}',
    '}',
  ];
  const file = (...fns: string[][]) =>
    ['package data', '', 'import (', '\t"context"', '\t"database/sql"', ')', '', ...fns.flatMap((f) => [...f, ''])].join('\n');
  const purgeFindings = async (source: string) => {
    const findings = await runLoopQueriesSlice([{ path: 'data/scope.go', content: source }], undefined, 'postgresql');
    const purgeLine = source.split('\n').findIndex((l) => l.includes('db.ExecContext')) + 1;
    return findings.filter((f) => f.line === purgeLine).length;
  };

  it('another function binding `db` to a map, before or after, does not hide the database', async () => {
    expect(await purgeFindings(file(cache, purge))).toBe(1);
    expect(await purgeFindings(file(purge, cache))).toBe(1);
  });

  // The card's shape: `rows` is a *sql.Rows parameter in one function and a
  // local holding the *sql.DB in the other. Each function's `rows` takes its
  // own binding, so the per-id delete is reported once in either order.
  const scan = [
    'func scanNames(rows *sql.Rows) {',
    '	for rows.Next() {',
    '	}',
    '}',
  ];
  const deleteEach = [
    'func deleteEach(ctx context.Context, db *sql.DB, ids []string) {',
    '	rows := db',
    '	for _, id := range ids {',
    '		rows.ExecContext(ctx, "DELETE FROM projects WHERE id = $1", id)',
    '	}',
    '}',
  ];
  /** Every finding, named by the function it falls in, so the two orders compare. */
  const findingsByFunction = async (source: string) => {
    const lines = source.split('\n');
    const findings = await runLoopQueriesSlice([{ path: 'data/scope.go', content: source }], undefined, 'postgresql');
    return findings.map((f) => {
      const fn = lines.slice(0, f.line).reverse().find((l) => l.startsWith('func '));
      return `${f.ruleId} in ${fn?.slice(5, fn.indexOf('('))}`;
    }).sort();
  };

  it('a *sql.Rows parameter in one function and a local `rows` in another: each takes its own binding, in either order', async () => {
    const first = await findingsByFunction(file(scan, deleteEach));
    const second = await findingsByFunction(file(deleteEach, scan));
    expect(first).toEqual(['loop-query in deleteEach']);
    expect(second).toEqual(first);
  });
});

describe('pagination and retry loops are not per-item', () => {
  const lines = (...body: string[]) => ['const db: D1Database = getDb();', '', ...body].join('\n');

  it('keyset pagination: each pass fetches a page after the last id of the one before', async () => {
    const { nu } = await slice(lines(
      'export async function allIds() {',
      '  const ids = [];',
      '  let lastId = 0;',
      '  while (true) {',
      "    const page = await db.query('SELECT id FROM projects WHERE id > ? ORDER BY id LIMIT ?', [lastId, 500]);",
      '    ids.push(...page);',
      '    if (page.length < 500) return ids;',
      '    lastId = page[page.length - 1].id;',
      '  }',
      '}',
    ));
    expect(nu).toEqual([]);
  });

  it('bounded retry: the body returns on success and repeats only through continue', async () => {
    const { nu } = await slice(lines(
      'export async function withRetry(sql) {',
      '  for (let attempt = 0; ; attempt++) {',
      '    try {',
      '      return await db.query(sql);',
      '    } catch (e) {',
      '      if (attempt < 2) continue;',
      '    }',
      '    throw new Error("gave up");',
      '  }',
      '}',
    ));
    expect(nu).toEqual([]);
  });

  it('a per-row statement inside a page loop is still reported', async () => {
    const { nu } = await slice(lines(
      'export async function touchAll() {',
      '  let offset = 0;',
      '  while (true) {',
      "    const page = await db.query('SELECT id FROM projects ORDER BY id LIMIT 100 OFFSET ?', [offset]);",
      '    for (const row of page) {',
      "      await db.query('UPDATE projects SET touched = 1 WHERE id = ?', [row.id]);",
      '    }',
      '    if (page.length < 100) return;',
      '    offset += page.length;',
      '  }',
      '}',
    ));
    expect(nu).toHaveLength(1);
    expect(nu[0]).toMatch(/:8:/);
  });

  it('a single-row lookup in a condition loop is per-item', async () => {
    const { nu } = await slice(lines(
      'export async function byName(names) {',
      '  let i = 0;',
      '  while (i < names.length) {',
      "    await db.query('SELECT id FROM projects WHERE name = ? LIMIT 1', [names[i]]);",
      '    i++;',
      '  }',
      '}',
    ));
    expect(nu).toHaveLength(1);
  });
});

describe('a Go page query with no detected dialect', () => {
  it('parses its numbered placeholders and is not per-item', async () => {
    const source = [
      'package data',
      '',
      'import (',
      '\t"context"',
      '\t"database/sql"',
      ')',
      '',
      'func allIDs(ctx context.Context, db *sql.DB) {',
      '\tvar lastID int64',
      '\tfor {',
      '\t\trows, _ := db.QueryContext(ctx, "SELECT id FROM projects WHERE id > $1 ORDER BY id LIMIT $2", lastID, 500)',
      '\t\tfor rows.Next() {',
      '\t\t\t_ = rows.Scan(&lastID)',
      '\t\t}',
      '\t}',
      '}',
    ].join('\n');
    const findings = await runLoopQueriesSlice([{ path: 'data/page.go', content: source }], undefined, null);
    expect(findings.filter((f) => f.ruleId === 'loop-query')).toEqual([]);
  });
});
