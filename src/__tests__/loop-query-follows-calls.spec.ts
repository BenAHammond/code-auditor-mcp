/** loop-query follows a Go loop's call to the query the called function runs. */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { runLoopQueriesSlice } from '../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const HEAD = ['package app', 'import ("context"; "database/sql")', 'type S struct { db *sql.DB }'];
const LOAD = [
  'func (s *S) load(ctx context.Context, id int) error {',
  '  return s.db.QueryRowContext(ctx, "SELECT name FROM users WHERE id = $1", id).Err()',
  '}',
];

async function findings(...body: string[]) {
  const content = [...HEAD, ...LOAD, ...body].join('\n');
  const found = await runLoopQueriesSlice([{ path: '/p/app/a.go', content }], undefined, 'postgres');
  return found.map((f) => ({ line: f.line, message: f.message, symbol: f.symbol }));
}

const IF_NEGATIVE = '    if id < 0 {';
const RETURN_NIL = '      return nil';
const LOAD_IN_BRANCH = '      s.load(ctx, id)';
/** A method whose loop body is `lines`; the loop is on line 8. */
const loop = (...lines: string[]) => [
  'func (s *S) All(ctx context.Context, ids []int) error {',
  '  for _, id := range ids {',
  ...lines,
  '  }',
  '  return nil',
  '}',
];

describe('a Go query written in the loop itself', () => {
  const EXEC = 's.db.ExecContext(ctx, "DELETE FROM users WHERE id = $1", id)';

  it('is clean when the loop steps by a batch or the query is on the way out', async () => {
    expect(await findings(
      'func (s *S) All(ctx context.Context, ids []int, size int) {',
      '  for i := 0; i < len(ids); i += size { s.db.ExecContext(ctx, "DELETE FROM users WHERE id = ANY($1)", ids[i:i+size]) }', '}')).toEqual([]);
    expect(await findings(...loop(IF_NEGATIVE, `      ${EXEC}`, RETURN_NIL, '    }'))).toEqual([]);
  });

  it('is reported per item, and in a loop that never ends', async () => {
    expect((await findings(...loop(`    ${EXEC}`))).map((f) => f.line)).toEqual([9]);
    expect(await findings('func (s *S) Run(ctx context.Context, id int) {', '  for {', `    ${EXEC}`, '  }', '}')).toHaveLength(1);
  });
});

describe('loop-query follows a call out of the loop', () => {
  it('names the call and the query it reaches', async () => {
    const found = await findings(...loop('    s.load(ctx, id)'));
    expect(found).toHaveLength(1);
    expect(found[0].line).toBe(9);
    expect(found[0].message).toContain('loop at line 8');
    expect(found[0].message).toContain('S.load, query at app/a.go:5');
  });

  it('follows calls through more than one function', async () => {
    const found = await findings(...loop('    s.outer(ctx, id)'), 'func (s *S) outer(ctx context.Context, id int) { s.load(ctx, id) }');
    expect(found.map((f) => f.message)).toEqual([expect.stringContaining('S.outer → S.load, query at')]);
  });

  it('reports a loop once when it queries directly and through a call', async () => {
    const found = await findings(...loop('    s.db.ExecContext(ctx, "DELETE FROM users WHERE id = $1", id)', '    s.load(ctx, id)'));
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('Database query inside loop');
  });

  it('is clean when the query runs once: before the loop, in its range, or on the way out', async () => {
    const list = 'func (s *S) list(ctx context.Context) []int { s.load(ctx, 1); return nil }';
    const once = [
      ['func (s *S) All(ctx context.Context, ids []int) {', '  s.load(ctx, 1)', '  for range ids { work() }', '}', 'func work() {}'],
      ['func (s *S) All(ctx context.Context) {', '  for _, id := range s.list(ctx) { work(id) }', '}', 'func work(id int) {}', list],
      loop(IF_NEGATIVE, LOAD_IN_BRANCH, RETURN_NIL, '    }'),
      loop(IF_NEGATIVE, LOAD_IN_BRANCH, '      break', '    }'),
    ];
    for (const body of once) expect(await findings(...body), body.join('\n')).toEqual([]);
  });

  it('still reports when only a function literal returns, or only a switch breaks', async () => {
    expect(await findings(...loop('    func() error {', LOAD_IN_BRANCH, RETURN_NIL, '    }()'))).toHaveLength(1);
    expect(await findings(...loop('    switch {', '    case id > 1:', LOAD_IN_BRANCH, '      break', '    }'))).toHaveLength(1);
  });

  it('is clean for a function literal the loop only stores, not for one it hands to a call', async () => {
    expect(await findings(...loop('    jobs = append(jobs, Job{Run: func() { s.load(ctx, id) }})'))).toEqual([]);
    expect(await findings(...loop('    run := func() { s.load(ctx, id) }', '    jobs[id] = run'))).toEqual([]);
    expect(await findings(...loop('    g.Go(func() error { return s.load(ctx, id) })'))).toHaveLength(1);
  });

  it('is clean for a call made for one named element, not for a call made for the rest', async () => {
    const only = [
      loop('    if id == 1 {', LOAD_IN_BRANCH, '    } else if id == 2 {', LOAD_IN_BRANCH, '    }'),
      loop('    switch id {', '    case 1, 2:', LOAD_IN_BRANCH, '    }'),
    ];
    for (const body of only) expect(await findings(...body), body.join('\n')).toEqual([]);
    expect(await findings(...loop('    if id == 1 {', '    } else {', LOAD_IN_BRANCH, '    }'))).toHaveLength(1);
    expect(await findings(...loop('    switch id {', '    default:', LOAD_IN_BRANCH, '    }'))).toHaveLength(1);
  });

  it('is clean when a pass is not an item: a fixed count, a batch step, a polling worker', async () => {
    const all = (...lines: string[]) => ['func (s *S) All(ctx context.Context, ids []int, size int) {', ...lines, '}'];
    const passes = [
      all('  for range 25 { s.load(ctx, 1) }'),
      all('  for i := 0; i < len(ids); i += size { s.load(ctx, i) }'),
      all('  for range size { go func() { for ctx.Err() == nil { s.load(ctx, 1) } }() }'),
    ];
    for (const body of passes) expect(await findings(...body), body.join('\n')).toEqual([]);
    expect(await findings(...all('  for i := 0; i < len(ids); i++ { s.load(ctx, ids[i]) }'))).toHaveLength(1);
    expect(await findings(...all('  for _, id := range ids { go func() { s.load(ctx, id) }() }'))).toHaveLength(1);
  });

  it('is clean in a loop over no data, and for a local that shares the name', async () => {
    expect(await findings('func (s *S) Run(ctx context.Context) {', '  for {', '    s.load(ctx, 1)', '  }', '}')).toEqual([]);
    expect(await findings(
      'func (s *S) All(ids []int, load func(int)) {', '  for _, id := range ids { load(id) }', '}',
      'func load(id int) { (&S{}).load(nil, id) }')).toEqual([]);
  });

  describe('a function that first returns a value it holds', () => {
    const viaCache = (...guard: string[]) => [
      ...loop('    s.cached(ctx, id)'),
      'func (s *S) cached(ctx context.Context, id int) any {',
      ...guard,
      '  s.load(ctx, id)',
      '  return nil',
      '}',
    ];

    it('is clean: the query runs only on a miss', async () => {
      const guards = [
        ['  if v, ok := s.cache.Get(id); ok { return v }'],
        ['  v, ok := s.byID[id]', '  if ok { return v }'],
        ['  if id > 0 {', '    if v, ok := s.cache.Get(id); ok {', '      u, ok := v.(*User)', '      if ok { return u }', '    }', '  }'],
      ];
      for (const guard of guards) expect(await findings(...viaCache(...guard)), guard.join('\n')).toEqual([]);
    });

    it('still reports when the check does not return what it found, or queries to find it', async () => {
      expect(await findings(...viaCache('  if _, ok := s.skip[id]; ok { return nil }'))).toHaveLength(1);
      expect(await findings(...viaCache('  if err := s.check(id); err != nil { return err }'))).toHaveLength(1);
      expect(await findings(...viaCache('  if v, ok := s.load(ctx, id); ok { return v }'))).toHaveLength(1);
    });
  });
});
