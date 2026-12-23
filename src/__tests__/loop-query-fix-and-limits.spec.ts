/**
 * loop-query gives a loop that calls a writing helper the write fix, and does
 * not report work a loop hands to a concurrency limit (errgroup SetLimit, a
 * semaphore channel, semaphore.Weighted). Real Go source through the slice.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runLoopQueriesSlice } from '../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const FOR_EACH_ID = '  for _, id := range ids {';
const HEAD = ['package app', 'import ("context"; "database/sql"; "golang.org/x/sync/errgroup")', 'type S struct { db *sql.DB }'];

async function findings(dialect: 'postgres' | null, ...body: string[]) {
  const content = [...HEAD, ...body].join('\n');
  return runLoopQueriesSlice([{ path: '/p/app/a.go', content }], undefined, dialect ?? undefined);
}

describe('loop-query picks the fix from the query a call reaches', () => {
  const INSERT_ROW = ['func (s *S) insertRow(ctx context.Context, id int) error {', '  _, err := s.db.ExecContext(ctx, "INSERT INTO events (id) VALUES ($1)", id)', '  return err', '}'];
  const LOAD_ROW = ['func (s *S) loadRow(ctx context.Context, id int) error {', '  return s.db.QueryRowContext(ctx, "SELECT name FROM events WHERE id = $1 FOR UPDATE", id).Err()', '}'];
  const loopCalling = (fn: string) => ['func (s *S) All(ctx context.Context, ids []int) {', FOR_EACH_ID, `    s.${fn}(ctx, id)`, '  }', '}'];

  for (const dialect of ['postgres', null] as const) {
    it(`a call that reaches an INSERT gets the write fix (dialect ${dialect ?? 'none'})`, async () => {
      const found = await findings(dialect, ...INSERT_ROW, ...loopCalling('insertRow'));
      expect(found).toHaveLength(1);
      expect(found[0].message).toContain('S.insertRow');
      expect(found[0].suggestion).toMatch(/^Write the rows in one statement after the loop/);
    });

    it(`a call that reads then inserts names the INSERT and gets the write fix (dialect ${dialect ?? 'none'})`, async () => {
      const APPEND = ['func (s *S) appendRow(ctx context.Context, id int) error {',
        '  var seq int', '  if err := s.db.QueryRowContext(ctx, "SELECT max(seq) FROM events WHERE id = $1", id).Scan(&seq); err != nil { return err }',
        '  _, err := s.db.ExecContext(ctx, "INSERT INTO events (id, seq) VALUES ($1, $2)", id, seq+1)', '  return err', '}'];
      const found = await findings(dialect, ...APPEND, ...loopCalling('appendRow'));
      expect(found).toHaveLength(1);
      expect(found[0].message).toContain('query at app/a.go:7'); // the INSERT, not the SELECT at :6
      expect(found[0].suggestion).toMatch(/^Write the rows in one statement after the loop/);
    });

    it(`a call that reaches a SELECT … FOR UPDATE keeps the read fix (dialect ${dialect ?? 'none'})`, async () => {
      const found = await findings(dialect, ...LOAD_ROW, ...loopCalling('loadRow'));
      expect(found).toHaveLength(1);
      expect(found[0].suggestion).toMatch(/^Read every row the loop needs in one query before it/);
    });
  }
});

describe('loop-query leaves work a loop hands to a concurrency limit', () => {
  const DELETE = 'db.ExecContext(ctx, "DELETE FROM t WHERE id = $1", id)';
  const fn = (...lines: string[]) => ['func run(ctx context.Context, db *sql.DB, ids []int) error {', ...lines, '  return nil', '}'];

  it('an errgroup with SetLimit is not reported', async () => {
    expect(await findings('postgres', ...fn(
      '  g, ctx := errgroup.WithContext(ctx)', '  g.SetLimit(4)',
      FOR_EACH_ID, `    g.Go(func() error { _, err := ${DELETE}; return err })`, '  }',
      '  _ = g.Wait()'))).toEqual([]);
  });

  it('a goroutine that takes a semaphore channel slot is not reported', async () => {
    expect(await findings('postgres', ...fn(
      '  slots := make(chan struct{}, 4)',
      FOR_EACH_ID, '    slots <- struct{}{}',
      `    go func() { defer func() { <-slots }(); ${DELETE} }()`, '  }'))).toEqual([]);
  });

  it('semaphore.Weighted Acquire in the loop with Release in the goroutine is not reported', async () => {
    expect(await findings('postgres', ...fn(
      FOR_EACH_ID, '    _ = sem.Acquire(ctx, 1)',
      `    go func() { defer sem.Release(1); ${DELETE} }()`, '  }'))).toEqual([]);
  });

  it('a goroutine per item with no limit is still reported', async () => {
    expect(await findings('postgres', ...fn(
      FOR_EACH_ID, `    go func() { ${DELETE} }()`, '  }'))).toHaveLength(1);
  });

  it('an errgroup with no SetLimit is still reported', async () => {
    expect(await findings('postgres', ...fn(
      '  g, ctx := errgroup.WithContext(ctx)',
      FOR_EACH_ID, `    g.Go(func() error { _, err := ${DELETE}; return err })`, '  }',
      '  _ = g.Wait()'))).toHaveLength(1);
  });
});

describe('loop-query leaves a TypeScript callback a concurrency limiter runs', () => {
  const ts = async (...lines: string[]) => {
    const content = ["import pg from 'pg';", 'const db = new pg.Pool();', ...lines].join('\n');
    return (await runLoopQueriesSlice([{ path: '/p/src/sync.ts', content }], undefined, 'postgres'))
      .filter((f) => f.ruleId === 'loop-query');
  };
  const QUERY = "db.query('SELECT name FROM accounts WHERE id = $1', [id])";
  const LOAD = 'export async function load(ids: number[]) {';

  it('a p-limit wrapped query is not reported', async () => {
    expect(await ts("import pLimit from 'p-limit';", 'const limit = pLimit(4);',
      LOAD,
      `  return Promise.all(ids.map((id) => limit(() => ${QUERY})));`, '}')).toEqual([]);
  });

  it('an unlimited Promise.all over map is still reported', async () => {
    expect(await ts(LOAD,
      `  return Promise.all(ids.map((id) => ${QUERY}));`, '}')).toHaveLength(1);
  });

  it('a call named limit that no limiter package made is still reported', async () => {
    expect(await ts('const limit = (f: () => unknown) => f();',
      LOAD,
      `  return Promise.all(ids.map((id) => limit(() => ${QUERY})));`, '}')).toHaveLength(1);
  });

  it('a for loop around a query is still reported', async () => {
    expect(await ts(LOAD,
      `  for (const id of ids) { await ${QUERY}; }`, '}')).toHaveLength(1);
  });
});
