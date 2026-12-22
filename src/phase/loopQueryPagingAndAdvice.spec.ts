/**
 * loop-query: a loop that drains pages (walks no collection, leaves when a
 * fetch comes back empty) runs its statements once per page, not per item; a
 * per-item read and a per-item write each get their own fix. The `describe`
 * blocks are the card's criteria.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runLoopQueriesSlice } from './runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const HEADER = 'package store\n\nimport (\n\t"context"\n\t"database/sql"\n)\n\n';

/** The loop-query findings for one Go function body over `db *sql.DB`. */
async function loopQueries(body: string) {
  const content = `${HEADER}func Run(ctx context.Context, db *sql.DB, ids []int64, cites []string) error {\n${body}\n\treturn nil\n}\n`;
  return (await runLoopQueriesSlice([{ path: '/p/store/run.go', content }])).filter((f) => f.ruleId === 'loop-query');
}

const DISMISS = 'If one query per item is deliberate (a bounded, concurrent per-item fetch), dismiss this finding with that reason';

describe('paging loop not reported', () => {
  it('a loop that reads a page per pass and returns on an empty page raises nothing', async () => {
    expect(await loopQueries([
      '\tvar after int64',
      '\tfor {',
      '\t\trows, err := db.QueryContext(ctx, "SELECT id FROM t WHERE id > $1 ORDER BY id", after)',
      '\t\tif err != nil {',
      '\t\t\treturn err',
      '\t\t}',
      '\t\tpage := collect(rows)',
      '\t\tif len(page) == 0 {',
      '\t\t\treturn nil',
      '\t\t}',
      '\t\tafter = page[len(page)-1]',
      '\t}',
    ].join('\n'))).toEqual([]);
  });
});

describe('per-element read still reported, with read advice', () => {
  it('a read per id is reported with the read-in-one-query fix', async () => {
    const found = await loopQueries([
      '\tfor _, id := range ids {',
      '\t\tvar name string',
      '\t\t_ = db.QueryRowContext(ctx, "SELECT name FROM t WHERE id = $1", id).Scan(&name)',
      '\t}',
    ].join('\n'));
    expect(found).toHaveLength(1);
    expect(found[0].suggestion).toContain('Read every row the loop needs in one query before it (`WHERE id = ANY($1)` / `IN (…)`, or a join)');
    expect(found[0].suggestion).toContain(DISMISS);
  });
});

describe('per-element write gets write advice', () => {
  it('an INSERT per item is reported with the multi-row INSERT fix', async () => {
    const found = await loopQueries([
      '\tfor _, c := range cites {',
      '\t\tif _, err := db.ExecContext(ctx, "INSERT INTO cites (id) VALUES ($1)", c); err != nil {',
      '\t\t\treturn err',
      '\t\t}',
      '\t}',
    ].join('\n'));
    expect(found).toHaveLength(1);
    expect(found[0].suggestion).toContain('a multi-row INSERT');
    expect(found[0].suggestion).toContain(DISMISS);
  });
});

/** The loop-query findings for a TypeScript function over a typed `db` handle. */
async function tsLoopQueries(lines: string[]) {
  const content = ['const db: D1Database = getDb();', '', ...lines].join('\n');
  return (await runLoopQueriesSlice([{ path: '/p/src/org.ts', content }], undefined, 'sqlite')).filter((f) => f.ruleId === 'loop-query');
}

describe('a chain walk one row per pass is still per-item', () => {
  it('a loop that follows the first row to its parent is reported', async () => {
    expect(await tsLoopQueries([
      'export async function ancestors(id) {',
      '  const path = [];',
      '  let current = id;',
      '  while (current) {',
      "    const rows = await db.query('SELECT * FROM orgs WHERE id = ? LIMIT 1', [current]);",
      '    if (rows.length === 0) break;',
      '    path.unshift(rows[0]);',
      '    current = rows[0].parentId;',
      '  }',
      '  return path;',
      '}',
    ])).toHaveLength(1);
  });

  it('a loop that reads a whole level per pass and advances from all of it is not', async () => {
    expect(await tsLoopQueries([
      'export async function descendants(id) {',
      '  const out = [];',
      '  let level = [id];',
      '  while (level.length > 0) {',
      "    const children = await db.query('SELECT * FROM orgs WHERE parent_id IN (?)', [level]);",
      '    if (children.length === 0) break;',
      '    out.push(...children);',
      '    level = children.map((c) => c.id);',
      '  }',
      '  return out;',
      '}',
    ])).toEqual([]);
  });
});
