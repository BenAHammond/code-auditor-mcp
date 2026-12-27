/**
 * loop-query regression cases: the loop shapes the rule must keep reporting and
 * the batched, hoisted, bounded and pipeline shapes it must leave alone. Each
 * was a unit spec; each now runs through a real audit.
 */
import type { CaseSamples } from './types.js';

/** The D1 handle every TypeScript case queries through. */
const D1 = 'const db: D1Database = getDb();\n';

/** A helper that writes one row: a loop calling it queries through the call. */
const SAVE = `${D1}
async function save(id: string): Promise<void> {
  await db.prepare('UPDATE t SET s = 1 WHERE id = ?').bind(id).run();
}
`;

/** Helpers whose names hold LLM action words inside other words (synthesis, thesis). */
const NAME_WORD_HELPERS = `${D1}
async function synthesisParentOf(id: string) {
  return db.prepare('SELECT parent FROM jobs WHERE id = ?').bind(id).first();
}
async function enqueueThesisJob(slug: string) {
  await db.prepare('INSERT INTO jobs (slug) VALUES (?)').bind(slug).run();
}
async function save(id: string) {
  await db.prepare('UPDATE t SET s = 1 WHERE id = ?').bind(id).run();
}
`;

/** A Go helper that writes one row. */
const GO_SAVE = `package jobs

import (
	"context"
	"database/sql"
)

func save(ctx context.Context, db *sql.DB, id string) {
	db.ExecContext(ctx, "UPDATE t SET s = 1 WHERE id = ?", id)
}
`;

/** The last line of a Go function that returns no error. */
const GO_RETURN_NIL_TAIL = '  return nil';
/** A Go file head: package, imports, a struct holding the handle. */
const GO_HEAD = ['package app', 'import ("context"; "database/sql"; "golang.org/x/sync/errgroup")', 'type S struct { db *sql.DB }'];
/** The Go loop line every concurrency case iterates with. */
const GO_FOR_EACH_ID = '  for _, id := range ids {';
/** A Go DELETE run per item. */
const GO_DELETE = 'db.ExecContext(ctx, "DELETE FROM t WHERE id = $1", id)';
/** A Go file of the head plus the given lines. */
const goFile = (...lines: string[]): string => [...GO_HEAD, ...lines, ''].join('\n');
/** A Go function running the given lines over ids. */
const goRun = (...lines: string[]): string => goFile('func run(ctx context.Context, db *sql.DB, ids []int) error {', ...lines, GO_RETURN_NIL_TAIL, '}');
/** A Go method that loops over ids calling the named method per item. */
const goLoopCalling = (fn: string): string[] => ['func (s *S) All(ctx context.Context, ids []int) {', GO_FOR_EACH_ID, `    s.${fn}(ctx, id)`, '  }', '}'];
/** A Go method that inserts one row. */
const GO_INSERT_ROW = ['func (s *S) insertRow(ctx context.Context, id int) error {', '  _, err := s.db.ExecContext(ctx, "INSERT INTO events (id) VALUES ($1)", id)', '  return err', '}'];
/** A Go method that reads the next sequence number, then inserts the row. */
const GO_APPEND_ROW = ['func (s *S) appendRow(ctx context.Context, id int) error {',
  '  var seq int', '  if err := s.db.QueryRowContext(ctx, "SELECT max(seq) FROM events WHERE id = $1", id).Scan(&seq); err != nil { return err }',
  '  _, err := s.db.ExecContext(ctx, "INSERT INTO events (id, seq) VALUES ($1, $2)", id, seq+1)', '  return err', '}'];
/** A Go method that reads one row FOR UPDATE. */
const GO_LOAD_ROW = ['func (s *S) loadRow(ctx context.Context, id int) error {', '  return s.db.QueryRowContext(ctx, "SELECT name FROM events WHERE id = $1 FOR UPDATE", id).Err()', '}'];
/** The fix a loop that writes gets. */
const WRITE_FIX = 'Write the rows in one statement after the loop';
/** The fix a loop that reads gets. */
const READ_FIX = 'Read every row the loop needs in one query before it';
/** A TypeScript pg file of the given lines. */
const pgFile = (...lines: string[]): string => ["import pg from 'pg';", 'const db = new pg.Pool();', ...lines, ''].join('\n');
/** A pg query per account id. */
const PG_QUERY = "db.query('SELECT name FROM accounts WHERE id = $1', [id])";
/** The function head every pg case loads through. */
const PG_LOAD = 'export async function load(ids: number[]) {';

/** A Go file with a struct handle and a load method on lines 4-6 (the query on line 5), then the given lines. */
const goFollow = (...body: string[]): string => ['package app', 'import ("context"; "database/sql")', 'type S struct { db *sql.DB }',
  'func (s *S) load(ctx context.Context, id int) error {',
  '  return s.db.QueryRowContext(ctx, "SELECT name FROM users WHERE id = $1", id).Err()',
  '}', ...body, ''].join('\n');
/** A method whose loop (line 8) runs the given body over ids. */
const goLoop = (...lines: string[]): string[] => ['func (s *S) All(ctx context.Context, ids []int) error {', '  for _, id := range ids {', ...lines, '  }', GO_RETURN_NIL_TAIL, '}'];
/** A method over ids and a batch size, running the given lines. */
const goAll = (...lines: string[]): string[] => ['func (s *S) All(ctx context.Context, ids []int, size int) {', ...lines, '}'];
/** A loop calling a cache-fronted helper whose body opens with the given guard. */
const goViaCache = (...guard: string[]): string => goFollow(...goLoop('    s.cached(ctx, id)'),
  'func (s *S) cached(ctx context.Context, id int) any {', ...guard, '  s.load(ctx, id)', GO_RETURN_NIL_TAIL, '}');
const GO_IF_NEGATIVE = '    if id < 0 {';
const GO_RETURN_NIL = '      return nil';
const GO_LOAD_IN_BRANCH = '      s.load(ctx, id)';
const GO_EXEC = 's.db.ExecContext(ctx, "DELETE FROM users WHERE id = $1", id)';

/** loop-query cases: the per-item shapes it reports and the bounded or batched shapes it leaves alone. */
export const LOOP_QUERY_CASES: CaseSamples = {
  'loop-query': {
    valid: [
      {
        name: 'a loop closing each open database handle sends no query',
        path: 'src/indexes.ts',
        code: `import Database from 'better-sqlite3';
/** One open index per database file. */
export class Index {
  private db: Database.Database | undefined;
  private static readonly byPath = new Map<string, Index>();
  /** Open the index stored in one file. */
  constructor(file: string) {
    this.db = new Database(file);
  }
  /** Close every open index. */
  static closeAll(): void {
    for (const db of Index.byPath.values()) {
      try { db.db?.close(); } catch { /* already closed */ }
    }
    Index.byPath.clear();
  }
}
`,
      },
      {
        name: 'Go: a loop calling Close on each *sql.DB sends no query',
        path: 'pools.go',
        code: goFile('func closeAll(dbs []*sql.DB) {', '  for _, db := range dbs {', '    db.Close()', '  }', '}'),
      },
      {
        name: 'a loop over a constant bucket list is a fixed fan-out, not per item',
        code: `${D1}const TARGETS: Array<[string, string]> = [
  ['hour', 'hour:2026-01-01T00'],
  ['day', 'day:2026-01-01'],
  ['alltime', 'alltime'],
];
export async function replayFanOut() {
  for (const [kind, key] of TARGETS) {
    const has = await db
      .prepare('SELECT 1 AS x FROM leaderboard WHERE bucket_kind = ? AND bucket_key = ? LIMIT 1')
      .bind(kind, key)
      .first();
    if (has) {
      await db.prepare('UPDATE leaderboard SET score = score + 1 WHERE bucket_kind = ? AND bucket_key = ?')
        .bind(kind, key).run();
    }
  }
}
`,
      },
      {
        name: 'rows mapped in memory after one query: the query is the subject of .map',
        code: `${D1}export function loadAll() {
  return db.prepare('SELECT * FROM items').all()
    .map((r: any) => ({ id: r.id }));
}
`,
      },
      {
        name: 'a statement prepared once and run inside an inline transaction',
        code: `${D1}
function syncNames(rows: Array<{ id: string; name: string }>) {
  const stmt = db.prepare('UPDATE t SET name = ? WHERE id = ?');
  db.transaction(() => {
    for (const row of rows) {
      stmt.run(row.name, row.id);
    }
  })();
}
`,
      },
      {
        name: 'a helper handed straight to transaction whose loop reuses one statement',
        code: `${D1}
function insertAllRows(rows: Array<{ id: string; name: string }>) {
  const stmt = db.prepare('INSERT INTO t (id, name) VALUES (?, ?)');
  for (const row of rows) {
    stmt.run(row.id, row.name);
  }
}

function runInsertAll(rows: Array<{ id: string; name: string }>) {
  db.transaction(insertAllRows)(rows);
}
`,
      },
      {
        name: 'a helper called inside the transaction callback whose loop reuses one statement',
        code: `${D1}
const insertPart = db.prepare('INSERT INTO t (id, name) VALUES (?, ?)');

function insertParts(row: { id: string; name: string }) {
  for (const part of row.name.split(',')) {
    insertPart.run(row.id, part);
  }
}

function runInsertParts(rows: Array<{ id: string; name: string }>) {
  db.transaction(() => {
    for (const row of rows) {
      insertParts(row);
    }
  })();
}
`,
      },
      {
        name: 'a statement prepared outside the loop and re-run with bound params',
        code: `${D1}
function deleteRows(rows: Array<{ id: string }>) {
  const stmt = db.prepare('DELETE FROM t WHERE id = ?');
  for (const row of rows) {
    stmt.run(row.id);
  }
}
`,
      },
      {
        name: 'a hoisted statement re-run through .bind(x).run()',
        code: `${D1}
function deleteBound(rows: Array<{ id: string }>) {
  const stmt = db.prepare('DELETE FROM t WHERE id = ?');
  for (const row of rows) {
    stmt.bind(row.id).run();
  }
}
`,
      },
      {
        name: 'a chunked IN(…) delete whose .run(...chunk) spreads a slice',
        code: `${D1}
function removeChunked(ids: number[]) {
  for (let i = 0; i < ids.length; i += 999) {
    const chunk = ids.slice(i, i + 999);
    const placeholders = chunk.map(() => '?').join(', ');
    db.prepare(\`DELETE FROM t WHERE id IN (\${placeholders})\`).run(...chunk);
  }
}
`,
      },
      {
        name: 'the same chunked delete over chunks from a named helper',
        code: `${D1}
function chunkArray<T>(arr: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function removeByHelperChunks(ids: number[]) {
  for (const chunk of chunkArray(ids, 999)) {
    const placeholders = chunk.map(() => '?').join(', ');
    db.prepare(\`DELETE FROM t WHERE id IN (\${placeholders})\`).run(...chunk);
  }
}
`,
      },
      {
        name: 'a batch insert that binds a mapped array per group',
        code: `${D1}
function insertGroups(groups: Array<Array<{ id: number }>>) {
  for (const group of groups) {
    db.prepare('INSERT INTO t (id) VALUES (?)').run(...group.map((r) => r.id));
  }
}
`,
      },
      {
        name: 'a queue consumer that acks and retries each message',
        code: `${D1}
type Job = { jobId: string };

async function queue(batch: MessageBatch<Job>, env: Env) {
  for (const msg of batch.messages) {
    try {
      await db.prepare('UPDATE jobs SET status = ? WHERE id = ?').bind('done', msg.body.jobId).run();
      msg.ack();
    } catch (e) {
      msg.retry();
    }
  }
}
`,
      },
      {
        name: 'an SQS-style consumer that acknowledges each record',
        code: `${D1}
async function handleRecords(records: { id: string }[]) {
  for (const record of records) {
    await db.prepare('INSERT INTO processed (id) VALUES (?)').bind(record.id).run();
    record.acknowledge();
  }
}
`,
      },
      {
        name: 'a consumer that nacks failed messages',
        code: `${D1}
async function drain(queue: MessageBatch<{ id: string }>) {
  for (const msg of queue.messages) {
    try {
      await db.prepare('DELETE FROM pending WHERE id = ?').bind(msg.body.id).run();
      msg.ack();
    } catch (e) {
      msg.nack();
    }
  }
}
`,
      },
      {
        name: 'a loop that passes a model client to a per-item extractor is an LLM pipeline',
        code: `${D1}
async function syncBuilds(targets: string[]) {
  const model = gatewayDeepseekModel('deepseek-v4-flash');
  for (const slug of targets) {
    const result = await extractBuildsFromCorpus(db, model, slug);
    await db.prepare('UPDATE jobs SET status = ? WHERE slug = ?').bind('done', slug).run();
    if (result.length === 0) {
      await db.prepare('DELETE FROM builds WHERE slug = ?').bind(slug).run();
    }
  }
}
`,
      },
      {
        name: 'a loop whose body calls an LLM action helper by name',
        code: `${D1}
async function reembedEach(rows: Array<{ id: string; body: string }>) {
  for (const row of rows) {
    const vector = await aiEmbed(row.body);
    await db.prepare('UPDATE rows SET vec = ? WHERE id = ?').bind(vector, row.id).run();
  }
}
`,
      },
      {
        name: 'a loop whose body makes a member model call',
        code: `${D1}
async function summarizeEach(items: string[]) {
  const model = new ChatModel();
  for (const item of items) {
    const text = await model.chat('summarize ' + item);
    await db.prepare('INSERT INTO summaries (id, text) VALUES (?, ?)').bind(item, text).run();
  }
}
`,
      },
      {
        name: 'a real LLM helper call next to the query',
        code: `${D1}
async function digest(rows: Array<{ id: string }>, model: unknown) {
  for (const row of rows) {
    const text = await summarize(model, row);
    db.prepare('INSERT INTO digests (id, body) VALUES (?, ?)').run(row.id, text);
  }
}
`,
      },
      {
        name: 'a loop that passes { model } to a per-item generator',
        code: `${D1}
async function metas(modes: string[], model: Model) {
  for (const mode of modes) {
    const doc = await generate({ db, model, mode });
    await db.prepare('INSERT INTO docs (mode, body) VALUES (?, ?)').bind(mode, doc).run();
  }
}
`,
      },
      {
        name: 'a loop that passes { env, modelId } to a per-item pipeline',
        code: `${D1}
async function rebuild(ids: string[], modelId: string) {
  for (const id of ids) {
    const out = await runPipeline(db, id, { env, modelId });
    await db.prepare('UPDATE builds SET body = ? WHERE id = ?').bind(out, id).run();
  }
}
`,
      },
      {
        name: 'Go: a statement prepared before the loop and re-run',
        path: 'store.go',
        code: `package p

import "database/sql"

func SaveAll(db *sql.DB, names []string) error {
	stmt, err := db.Prepare("INSERT INTO people (name) VALUES ($1)")
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, n := range names {
		if _, err := stmt.Exec(n); err != nil {
			return err
		}
	}
	return nil
}
`,
      },
      {
        name: 'Go: a statement prepared before the loop in a method, inside a transaction',
        path: 'store.go',
        code: `package p

import (
	"context"
	"database/sql"
)

type Store struct{ db *sql.DB }

func (s *Store) SaveAll(ctx context.Context, names []string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	stmt, err := tx.PrepareContext(ctx, "INSERT INTO people (name) VALUES ($1)")
	if err != nil {
		return err
	}
	defer stmt.Close()
	for _, n := range names {
		if _, err := stmt.ExecContext(ctx, n); err != nil {
			return err
		}
	}
	return tx.Commit()
}
`,
      },
      {
        name: 'Go: a model parameter handed to a per-item call is an LLM client',
        path: 'param.go',
        code: `package svc

import (
	"context"
	"database/sql"
)

func run(ctx context.Context, db *sql.DB, model Client, ids []string) {
	for _, id := range ids {
		summarize(ctx, model, id)
		db.ExecContext(ctx, "UPDATE t SET s = 1 WHERE id = $1", id)
	}
}
`,
      },
      {
        name: 'TypeScript poll: a counting loop that awaits sleep each pass',
        code: `${D1}const MAX = 12;

export async function waitForDrain() {
  let done = false;
  for (let i = 0; i < MAX && !done; i++) {
    await sleep(5000);
    const r = await db.prepare('SELECT COUNT(*) AS n FROM jobs').first();
    done = r.n === 0;
  }
}
`,
      },
      {
        name: 'TypeScript poll: a workflow step.sleep each pass',
        code: `${D1}
export async function waitForRun(step: WorkflowStep, runId: string) {
  let done = false;
  for (let i = 0; i < 20 && !done; i++) {
    await step.sleep('wait', '5 minutes');
    const r = await db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE run_id = ?').bind(runId).first();
    done = r.n === 0;
  }
}
`,
      },
      {
        name: 'Go poll: a counting loop that calls time.Sleep each pass',
        path: 'poll.go',
        code: `package jobs

import (
	"database/sql"
	"time"
)

func WaitForDrain(db *sql.DB, maxTries int) {
	var n int
	for i := 0; i < maxTries; i++ {
		time.Sleep(time.Second)
		db.QueryRow("SELECT COUNT(*) FROM jobs").Scan(&n)
	}
}
`,
      },
      {
        name: 'an LLM pipeline loop calling a querying helper',
        path: 'pipeline.ts',
        code: `${SAVE}
export async function runPipelineSave(ids: string[], model: LanguageModel) {
  for (const id of ids) {
    await summarize({ model, id });
    await save(id);
  }
}
`,
      },
      {
        name: 'a queue consumer calling a querying helper',
        path: 'consumer.ts',
        code: `${SAVE}
export async function consume(batch: MessageBatch<{ id: string }>) {
  for (const msg of batch.messages) {
    await save(msg.body.id);
    msg.ack();
  }
}
`,
      },
      {
        name: 'Go: an LLM pipeline loop calling a querying helper',
        path: 'pipeline.go',
        code: `${GO_SAVE}
func Run(ctx context.Context, db *sql.DB, client *Client, model string, ids []string) {
	for _, id := range ids {
		client.Summarize(ctx, model, id)
		save(ctx, db, id)
	}
}
`,
      },
      {
        name: 'the reported call that hands over a model client still exempts its loop',
        path: 'client.ts',
        code: `${NAME_WORD_HELPERS}
async function processHero(model: LanguageModel, slug: string) {
  await db.prepare('INSERT INTO builds (slug) VALUES (?)').bind(slug).run();
}

export async function runHeroes(model: LanguageModel, slugs: string[]) {
  for (const s of slugs) {
    await processHero(model, s);
  }
}
`,
      },
      {
        name: 'a real LLM call beside the helper exempts the loop',
        path: 'engine.ts',
        code: `${NAME_WORD_HELPERS}
export async function runEngine(ids: string[]) {
  for (const id of ids) {
    await thesisEngine(id);
    await save(id);
  }
}
`,
      },
      {
        name: 'a loop over a module const array is a fixed count',
        path: 'roles.ts',
        code: `${D1}const ROLES = ['tank', 'damage', 'support'] as const;

export async function byRole() {
  for (const r of ROLES) {
    await db.prepare('SELECT 1 FROM t WHERE r = ?').bind(r).first();
  }
}
`,
      },
      {
        name: 'Go: an errgroup with SetLimit bounds the concurrency',
        path: 'a.go',
        code: goRun('  g, ctx := errgroup.WithContext(ctx)', '  g.SetLimit(4)',
          GO_FOR_EACH_ID, `    g.Go(func() error { _, err := ${GO_DELETE}; return err })`, '  }', '  _ = g.Wait()'),
      },
      {
        name: 'Go: a goroutine that takes a semaphore channel slot',
        path: 'a.go',
        code: goRun('  slots := make(chan struct{}, 4)', GO_FOR_EACH_ID, '    slots <- struct{}{}',
          `    go func() { defer func() { <-slots }(); ${GO_DELETE} }()`, '  }'),
      },
      {
        name: 'Go: semaphore.Weighted Acquire in the loop, Release in the goroutine',
        path: 'a.go',
        code: goRun(GO_FOR_EACH_ID, '    _ = sem.Acquire(ctx, 1)', `    go func() { defer sem.Release(1); ${GO_DELETE} }()`, '  }'),
      },
      {
        name: 'a p-limit wrapped query',
        path: 'sync.ts',
        code: pgFile("import pLimit from 'p-limit';", 'const limit = pLimit(4);', PG_LOAD,
          `  return Promise.all(ids.map((id) => limit(() => ${PG_QUERY})));`, '}'),
      },
      {
        name: 'Go: a loop stepping by a batch, its query over the batch',
        path: 'a.go',
        code: goFollow('func (s *S) All(ctx context.Context, ids []int, size int) {', '  for i := 0; i < len(ids); i += size { s.db.ExecContext(ctx, "DELETE FROM users WHERE id = ANY($1)", ids[i:i+size]) }', '}'),
      },
      {
        name: 'Go: a query on the way out of the loop',
        path: 'a.go',
        code: goFollow(...goLoop(GO_IF_NEGATIVE, `      ${GO_EXEC}`, GO_RETURN_NIL, '    }')),
      },
      {
        name: 'Go: a call that queries once, before the loop',
        path: 'a.go',
        code: goFollow('func (s *S) All(ctx context.Context, ids []int) {', '  s.load(ctx, 1)', '  for range ids { work() }', '}', 'func work() {}'),
      },
      {
        name: 'Go: a call that queries once, in the loop\'s range',
        path: 'a.go',
        code: goFollow('func (s *S) All(ctx context.Context) {', '  for _, id := range s.list(ctx) { work(id) }', '}', 'func work(id int) {}', 'func (s *S) list(ctx context.Context) []int { s.load(ctx, 1); return nil }'),
      },
      {
        name: 'Go: a call on the way out (return)',
        path: 'a.go',
        code: goFollow(...goLoop(GO_IF_NEGATIVE, GO_LOAD_IN_BRANCH, GO_RETURN_NIL, '    }')),
      },
      {
        name: 'Go: a call on the way out (break)',
        path: 'a.go',
        code: goFollow(...goLoop(GO_IF_NEGATIVE, GO_LOAD_IN_BRANCH, '      break', '    }')),
      },
      {
        name: 'Go: a function literal the loop only appends to a list',
        path: 'a.go',
        code: goFollow(...goLoop('    jobs = append(jobs, Job{Run: func() { s.load(ctx, id) }})')),
      },
      {
        name: 'Go: a function literal the loop only stores in a map',
        path: 'a.go',
        code: goFollow(...goLoop('    run := func() { s.load(ctx, id) }', '    jobs[id] = run')),
      },
      {
        name: 'Go: a call for named elements in an if/else-if chain',
        path: 'a.go',
        code: goFollow(...goLoop('    if id == 1 {', GO_LOAD_IN_BRANCH, '    } else if id == 2 {', GO_LOAD_IN_BRANCH, '    }')),
      },
      {
        name: 'Go: a call for named elements in a switch case',
        path: 'a.go',
        code: goFollow(...goLoop('    switch id {', '    case 1, 2:', GO_LOAD_IN_BRANCH, '    }')),
      },
      {
        name: 'Go: a fixed count of passes',
        path: 'a.go',
        code: goFollow(...goAll('  for range 25 { s.load(ctx, 1) }')),
      },
      {
        name: 'Go: a loop stepping by a batch, calling per batch',
        path: 'a.go',
        code: goFollow(...goAll('  for i := 0; i < len(ids); i += size { s.load(ctx, i) }')),
      },
      {
        name: 'Go: a polling worker per slot',
        path: 'a.go',
        code: goFollow(...goAll('  for range size { go func() { for ctx.Err() == nil { s.load(ctx, 1) } }() }')),
      },
      {
        name: 'Go: an endless loop over no data',
        path: 'a.go',
        code: goFollow('func (s *S) Run(ctx context.Context) {', '  for {', '    s.load(ctx, 1)', '  }', '}'),
      },
      {
        name: 'Go: a local func value that shares the method\'s name',
        path: 'a.go',
        code: goFollow('func (s *S) All(ids []int, load func(int)) {', '  for _, id := range ids { load(id) }', '}', 'func load(id int) { (&S{}).load(nil, id) }'),
      },
      {
        name: 'Go: a cache hit returned before the query (Get)',
        path: 'a.go',
        code: goViaCache('  if v, ok := s.cache.Get(id); ok { return v }'),
      },
      {
        name: 'Go: a cache hit returned before the query (map lookup)',
        path: 'a.go',
        code: goViaCache('  v, ok := s.byID[id]', '  if ok { return v }'),
      },
      {
        name: 'Go: a cache hit returned before the query (nested type check)',
        path: 'a.go',
        code: goViaCache('  if id > 0 {', '    if v, ok := s.cache.Get(id); ok {', '      u, ok := v.(*User)', '      if ok { return u }', '    }', '  }'),
      },
    ],
    invalid: [
      {
        name: 'a per-delta write in a loop, even when the remote writes are batched',
        code: `${D1}interface Delta { userId: string; handle: string; score: number; answers: number }
export function applyDeltas(deltas: Delta[]) {
  const stmts: any[] = [];
  for (const d of deltas) {
    db.exec(
      'INSERT INTO totals (user_id, handle, score, answers) VALUES (?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET score = totals.score + excluded.score',
      d.userId, d.handle, d.score, d.answers,
    );
    stmts.push(db.prepare('INSERT INTO leaderboard (bucket_kind, bucket_key, user_id) VALUES (?,?,?)')
      .bind('alltime', 'alltime', d.userId));
  }
}
`,
      },
      {
        name: 'a while-loop existence probe',
        code: `${D1}export async function uniquifyHandle(base: string): Promise<string> {
  let handle = base;
  let i = 0;
  while (true) {
    const taken = await db.prepare('SELECT id FROM users WHERE handle = ?').bind(handle).first();
    if (!taken) break;
    i += 1;
    handle = base.slice(0, 18) + String(i);
  }
  return handle;
}
`,
      },
      {
        name: 'a query inside the .forEach callback runs per item',
        code: `${D1}export function processRows(ids: string[]) {
  ids.forEach((id) => {
    db.prepare('SELECT * FROM items WHERE id = ?').bind(id).all();
  });
}
`,
      },
      {
        name: 'a prepare inside the loop with no transaction',
        code: `${D1}
function removeStale(ids: number[]) {
  for (const id of ids) {
    db.prepare('DELETE FROM t WHERE id = ?').run(id);
  }
}
`,
      },
      {
        name: 'a transaction-wrapped helper that re-prepares per item',
        code: `${D1}
function deleteEach(rows: Array<{ id: number }>) {
  for (const row of rows) {
    db.prepare('DELETE FROM t WHERE id = ?').run(row.id);
  }
}

function runDeleteEach(rows: Array<{ id: number }>) {
  db.transaction(() => { deleteEach(rows); })();
}
`,
      },
      {
        name: 'a helper handed straight to transaction that re-prepares per item',
        code: `${D1}
function deleteEachRow(rows: Array<{ id: number }>) {
  for (const row of rows) {
    db.prepare('DELETE FROM t WHERE id = ?').run(row.id);
  }
}

function runDeleteEachRow(rows: Array<{ id: number }>) {
  db.transaction(deleteEachRow)(rows);
}
`,
      },
      {
        name: 'a direct db.exec with inline SQL per item',
        code: `${D1}
function insertEach(rows: Array<{ id: string }>) {
  for (const row of rows) {
    db.exec('INSERT INTO t (id) VALUES (?)', row.id);
  }
}
`,
      },
      {
        name: 'a direct db.query with inline SQL per item',
        code: `${D1}
function selectEach(ids: Array<number>) {
  for (const id of ids) {
    db.query('SELECT name FROM t WHERE id = ?', [id]);
  }
}
`,
      },
      {
        name: 'a querying helper called per item, with no hoisted statement',
        code: `${D1}
async function resolveHero(db: D1Database, slug: string) {
  return db.prepare('SELECT id FROM heroes WHERE slug = ?1 LIMIT 1').bind(slug).first();
}

async function resolveAll(slugs: Array<string>) {
  for (const slug of slugs) {
    await resolveHero(db, slug);
  }
}
`,
      },
      {
        name: 'run(e.id) binds one element per pass',
        code: `${D1}
function updateEach(rows: Array<{ id: number }>) {
  for (const e of rows) {
    db.prepare('UPDATE t SET x = 1 WHERE id = ?').run(e.id);
  }
}
`,
      },
      {
        name: 'run(row.id, row.name) binds one element per pass',
        code: `${D1}
function insertEachRow(rows: Array<{ id: number; name: string }>) {
  for (const row of rows) {
    db.prepare('INSERT INTO t (id, name) VALUES (?, ?)').run(row.id, row.name);
  }
}
`,
      },
      {
        name: 'a chunked loop that re-loops over each chunk per element',
        code: `${D1}
function removeChunkThenEach(ids: number[]) {
  for (let i = 0; i < ids.length; i += 999) {
    const chunk = ids.slice(i, i + 999);
    for (const id of chunk) {
      db.prepare('DELETE FROM t WHERE id = ?').run(id);
    }
  }
}
`,
      },
      {
        name: 'a spread of the loop element over a plain collection',
        code: `${D1}
function insertTuples(rows: Array<[number, string]>) {
  for (const row of rows) {
    db.prepare('INSERT INTO t (id, name) VALUES (?, ?)').run(...row);
  }
}
`,
      },
      {
        name: 'a plain N+1 with no queue lifecycle call',
        code: `${D1}
async function getUserOrders(ids: string[]) {
  for (const id of ids) {
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
    const orders = await db.prepare('SELECT * FROM orders WHERE user_id = ?').bind(id).all();
  }
}
`,
        count: 1,
      },
      {
        name: 'a query per item whose body makes an unrelated member call',
        code: `${D1}
async function migrateRows(items: { id: string }[]) {
  for (const item of items) {
    await db.prepare('UPDATE rows SET migrated = 1 WHERE id = ?').bind(item.id).run();
    item.markSeen();
  }
}
`,
      },
      {
        name: 'a Drizzle select chain per item',
        code: `import { drizzle } from 'drizzle-orm/libsql';
import { createClient } from '@libsql/client';
const db = drizzle(createClient({ url: 'file:app.db' }));

async function syncDrizzle(ids: string[]) {
  for (const id of ids) {
    await db.select().from('users' as any).where((s) => s\`id = \${id}\`);
  }
}
`,
      },
      {
        name: 'a Prisma findUnique per item',
        code: `import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

async function syncPrismaUnique(ids: number[]) {
  for (const id of ids) {
    await prisma.user.findUnique({ where: { id } });
  }
}
`,
      },
      {
        name: 'a Prisma findMany per item',
        code: `import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

async function syncPrismaMany(names: string[]) {
  for (const name of names) {
    await prisma.user.findMany({ where: { name } });
  }
}
`,
      },
      {
        name: 'a per-row write in an inner loop under a batched LLM call',
        code: `${D1}
async function reembedBatched(rows: Array<{ id: string; body: string }>) {
  for (let i = 0; i < rows.length; i += 50) {
    const batch = rows.slice(i, i + 50);
    const vectors = await aiEmbed(batch.map((r) => r.body));
    for (let j = 0; j < batch.length; j++) {
      await db.prepare('UPDATE rows SET vec = ? WHERE id = ?').bind(vectors[j], batch[j].id).run();
    }
  }
}
`,
        count: 1,
      },
      {
        name: 'a query per item behind a generic, non-LLM helper name',
        code: `${D1}
async function migrateExtracted(ids: string[]) {
  for (const id of ids) {
    const rows = await extractRows(db, id);
    await db.prepare('UPDATE rows SET migrated = 1 WHERE id = ?').bind(id).run();
  }
}
`,
      },
      {
        name: 'two separate loops are two findings',
        code: `${D1}
async function runBoth(ids: string[]) {
  for (const id of ids) {
    await db.prepare('SELECT * FROM a WHERE id = ?').bind(id).first();
  }
  for (const id of ids) {
    await db.prepare('SELECT * FROM b WHERE id = ?').bind(id).first();
  }
}
`,
        count: 2,
      },
      {
        name: 'Go: a SQL call that passes a model value is not an LLM call',
        path: 'ledger.go',
        code: `package ledger

import (
	"context"
	"database/sql"
)

type Version struct{ Kind, ModelName string }

func insertLetters(ctx context.Context, tx *sql.Tx, caseID int64, versions []Version) error {
	for _, version := range versions {
		kind := version.Kind
		model := version.ModelName
		var current int
		if err := tx.QueryRowContext(ctx, "SELECT COALESCE(MAX(VERSION_NUMBER), 0) FROM letters WHERE case_id = ? AND kind = ?", caseID, kind).Scan(&current); err != nil {
			return err
		}
		if _, err := tx.ExecContext(ctx, "INSERT INTO letters (case_id, model) VALUES (?, ?)", caseID, model); err != nil {
			return err
		}
	}
	return nil
}
`,
        count: 1,
      },
      {
        name: 'TypeScript: a prepared SQL call that passes model is not an LLM call',
        code: `${D1}
function recordModel(ids: string[], model: string) {
  for (const id of ids) {
    db.prepare('SELECT 1 FROM t WHERE id = ?').get(id);
    db.prepare('INSERT INTO log (id, model) VALUES (?, ?)').run(id, model);
  }
}
`,
        count: 1,
      },
      {
        name: 'an options object that names no model client exempts nothing',
        code: `${D1}
async function loadByMeta(ids: string[]) {
  for (const id of ids) {
    const meta = await fetchRow({ id, limit: 1 });
    await db.prepare('SELECT * FROM rows WHERE id = ?').bind(meta.id).first();
  }
}
`,
        count: 1,
      },
      {
        name: 'Go: a real per-item query',
        path: 'store.go',
        code: `package p

import "database/sql"

func LoadEach(db *sql.DB, ids []int) error {
	for _, id := range ids {
		if _, err := db.Query("SELECT name FROM people WHERE id = $1", id); err != nil {
			return err
		}
	}
	return nil
}
`,
        count: 1,
      },
      {
        name: 'fluent chain: the finding anchors on the db receiver, not on await',
        code: `${D1}export async function loadFluent(ids: string[]) {
  for (const id of ids) {
    const row = await db.prepare("SELECT * FROM t WHERE id = ?").bind(id).all<{ id: string }>();
    void row;
  }
}
`,
        count: 1,
      },
      {
        name: 'single call: db.all<T>(…) per item',
        code: `${D1}export async function loadSingle(ids: string[]) {
  for (const id of ids) {
    const rows = await db.all<{ id: string }>("SELECT * FROM t WHERE id = ?", [id]);
    void rows;
  }
}
`,
        count: 1,
      },
      {
        name: 'Go: a package named model is not an LLM client',
        path: 'svc.go',
        code: `package svc

import (
	"context"
	"database/sql"

	"example.com/app/internal/model"
)

func record(ctx context.Context, kind model.Kind, id string) {}

func run(ctx context.Context, db *sql.DB, ids []string) {
	for _, id := range ids {
		record(ctx, model.KindAdmin, id)
		db.ExecContext(ctx, "UPDATE t SET s = 1 WHERE id = $1", id)
	}
}
`,
        count: 1,
      },
      {
        name: 'TypeScript: a namespace import named model is not an LLM client',
        path: 'ns.ts',
        code: `import * as model from './model';
${D1}
export async function runRecords(ids: string[]) {
  for (const id of ids) {
    record(model.KIND, id);
    await db.prepare('UPDATE t SET s = 1 WHERE id = ?').bind(id).run();
  }
}
`,
        count: 1,
      },
      {
        name: 'a backoff only on error is not a poll',
        code: `${D1}
export async function loadWithBackoff(ids: string[]) {
  for (const id of ids) {
    try {
      await db.prepare('SELECT * FROM t WHERE id = ?').bind(id).first();
    } catch {
      await sleep(100);
    }
  }
}
`,
        count: 1,
      },
      {
        name: 'Go: a plain loop calling a querying helper',
        path: 'plain.go',
        code: `${GO_SAVE}
func Run(ctx context.Context, db *sql.DB, ids []string) {
	for _, id := range ids {
		save(ctx, db, id)
	}
}
`,
        count: 1,
      },
      {
        name: 'a plain loop calling a querying helper is reported at the call',
        path: 'plain.ts',
        code: `${SAVE}
export async function saveEach(ids: string[]) {
  for (const id of ids) {
    await save(id);
  }
}
`,
        count: 1,
        mentions: ['save'],
      },
      {
        name: 'an action word inside another word (synthesis) is not an LLM call',
        path: 'synthesis.ts',
        code: `${NAME_WORD_HELPERS}
export async function parentsOf(ids: string[]) {
  for (const id of ids) {
    await synthesisParentOf(id);
  }
}
`,
        count: 1,
      },
      {
        name: 'a call with an action word inside another word exempts nothing beside it',
        path: 'beside.ts',
        code: `${NAME_WORD_HELPERS}
export async function planEach(ids: string[]) {
  for (const id of ids) {
    const plan = synthesisPlan(id);
    await save(plan.id);
  }
}
`,
        count: 1,
      },
      {
        name: 'the reported call cannot exempt its own loop',
        path: 'enqueue.ts',
        code: `${NAME_WORD_HELPERS}
export async function enqueueAll(slugs: string[]) {
  for (const s of slugs) {
    await enqueueThesisJob(s);
  }
}
`,
        count: 1,
      },
      {
        name: 'a const array spread from data is read from data',
        path: 'retire.ts',
        code: `${D1}
export async function retire(obsolete: Map<string, number>) {
  const ids = [...obsolete.keys()];
  for (const id of ids) {
    await db.prepare('UPDATE builds SET active = 0 WHERE id = ?').bind(id).run();
  }
}
`,
        count: 1,
      },
      {
        name: 'an inline array literal that spreads data is read from data',
        path: 'nominate.ts',
        code: `${D1}
export async function nominate(cited: string[]) {
  for (const id of [...new Set(cited)]) {
    await db.prepare('INSERT INTO nominations (id) VALUES (?)').bind(id).run();
  }
}
`,
        count: 1,
      },
      {
        name: 'a const array the file pushes into is read from data',
        path: 'roles-pushed.ts',
        code: `${D1}const ROLES = ['tank'];
ROLES.push(readRole());

export async function byPushedRole() {
  for (const r of ROLES) {
    await db.prepare('SELECT 1 FROM t WHERE r = ?').bind(r).first();
  }
}
`,
        count: 1,
      },
      {
        name: 'a count capped by a const is still per pass',
        path: 'drain.ts',
        code: `${D1}const MAX = 36;

export async function drain() {
  let done = false;
  for (let i = 0; i < MAX && !done; i++) {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM jobs').first();
    done = row.n === 0;
  }
}
`,
        count: 1,
      },
      {
        name: 'a count read from data',
        path: 'rows.ts',
        code: `${D1}
export async function loadIndexed(rows: Array<{ id: string }>) {
  for (let i = 0; i < rows.length; i++) {
    await db.prepare('SELECT * FROM t WHERE id = ?').bind(rows[i].id).first();
  }
}
`,
        count: 1,
      },
      {
        name: 'Go: a call that reaches an INSERT names the call and gets the write fix',
        path: 'a.go',
        code: goFile(...GO_INSERT_ROW, ...goLoopCalling('insertRow')),
        count: 1,
        mentions: ['S.insertRow', WRITE_FIX],
      },
      {
        name: 'Go, no dialect: a call that reaches an INSERT gets the write fix',
        path: 'a.go',
        code: goFile(...GO_INSERT_ROW, ...goLoopCalling('insertRow')),
        ownProject: true,
        dependencies: {},
        count: 1,
        mentions: ['S.insertRow', WRITE_FIX],
      },
      {
        name: 'Go: a call that reads then inserts names the INSERT and gets the write fix',
        path: 'a.go',
        code: goFile(...GO_APPEND_ROW, ...goLoopCalling('appendRow')),
        count: 1,
        mentions: ['a.go:7', WRITE_FIX],
      },
      {
        name: 'Go: a call that reaches a SELECT … FOR UPDATE keeps the read fix',
        path: 'a.go',
        code: goFile(...GO_LOAD_ROW, ...goLoopCalling('loadRow')),
        count: 1,
        mentions: [READ_FIX],
      },
      {
        name: 'Go: a goroutine per item with no limit',
        path: 'a.go',
        code: goRun(GO_FOR_EACH_ID, `    go func() { ${GO_DELETE} }()`, '  }'),
        count: 1,
      },
      {
        name: 'Go: an errgroup with no SetLimit',
        path: 'a.go',
        code: goRun('  g, ctx := errgroup.WithContext(ctx)', GO_FOR_EACH_ID,
          `    g.Go(func() error { _, err := ${GO_DELETE}; return err })`, '  }', '  _ = g.Wait()'),
        count: 1,
      },
      {
        name: 'an unlimited Promise.all over map',
        path: 'sync.ts',
        code: pgFile(PG_LOAD, `  return Promise.all(ids.map((id) => ${PG_QUERY}));`, '}'),
        count: 1,
      },
      ...([
        ['a parenthesized receiver', '(db)'],
        ['an awaited receiver', '(await db)'],
      ] as const).map(([what, receiver]) => ({
        name: `the handle behind ${what} is the handle: a query per item through it`,
        path: 'sync.ts',
        code: pgFile(PG_LOAD, '  for (const id of ids) {', `    await ${PG_QUERY.replace('db.query', `${receiver}.query`)};`, '  }', '}'),
        count: 1,
      })),
      {
        name: 'the handle read out of a map by key is the handle: a query per item through it',
        path: 'sync.ts',
        code: ["import pg from 'pg';", "const pools: Record<string, pg.Pool> = { main: new pg.Pool() };", PG_LOAD, '  for (const id of ids) {',
          `    await ${PG_QUERY.replace('db.query', "pools['main'].query")};`, '  }', '}', ''].join('\n'),
        count: 1,
      },
      {
        name: 'Go: a handle returned by a function the file declares is still queried once per item',
        path: 'store.go',
        code: ['package store', '', 'import (', '\t"context"', '\t"database/sql"', ')', '', 'var shared *sql.DB', '',
          'func conn() *sql.DB { return shared }', '', '// Names loads each name one query at a time.',
          'func Names(ctx context.Context, ids []string) {', '\tfor _, id := range ids {',
          '\t\tconn().QueryContext(ctx, "SELECT name FROM accounts WHERE id = $1", id)', '\t}', '}', ''].join('\n'),
        dependencies: {},
        count: 1,
      },
      {
        name: 'a call named limit that no limiter package made',
        path: 'sync.ts',
        code: pgFile('const limit = (f: () => unknown) => f();', PG_LOAD,
          `  return Promise.all(ids.map((id) => limit(() => ${PG_QUERY})));`, '}'),
        count: 1,
      },
      {
        name: 'a pg query in a for loop',
        path: 'sync.ts',
        code: pgFile(PG_LOAD, `  for (const id of ids) { await ${PG_QUERY}; }`, '}'),
        count: 1,
      },
      {
        name: 'Go: a query written in the loop, per item',
        path: 'a.go',
        code: goFollow(...goLoop(`    ${GO_EXEC}`)),
        count: 1,
      },
      {
        name: 'Go: a query in a loop that never ends',
        path: 'a.go',
        code: goFollow('func (s *S) Run(ctx context.Context, id int) {', '  for {', `    ${GO_EXEC}`, '  }', '}'),
        count: 1,
      },
      {
        name: 'Go: a call names the loop line and the query it reaches',
        path: 'a.go',
        code: goFollow(...goLoop('    s.load(ctx, id)')),
        count: 1,
        mentions: ['loop at line 8', 'S.load, query at'],
      },
      {
        name: 'Go: calls followed through more than one function',
        path: 'a.go',
        code: goFollow(...goLoop('    s.outer(ctx, id)'), 'func (s *S) outer(ctx context.Context, id int) { s.load(ctx, id) }'),
        count: 1,
        mentions: ['S.outer → S.load, query at'],
      },
      {
        name: 'Go: a loop that queries directly and through a call is one finding',
        path: 'a.go',
        code: goFollow(...goLoop(`    ${GO_EXEC}`, '    s.load(ctx, id)')),
        count: 1,
        mentions: ['Database query inside loop'],
      },
      {
        name: 'Go: only a function literal returns',
        path: 'a.go',
        code: goFollow(...goLoop('    func() error {', GO_LOAD_IN_BRANCH, GO_RETURN_NIL, '    }()')),
        count: 1,
      },
      {
        name: 'Go: only a switch breaks',
        path: 'a.go',
        code: goFollow(...goLoop('    switch {', '    case id > 1:', GO_LOAD_IN_BRANCH, '      break', '    }')),
        count: 1,
      },
      {
        name: 'Go: a function literal handed to a call runs per item',
        path: 'a.go',
        code: goFollow(...goLoop('    g.Go(func() error { return s.load(ctx, id) })')),
        count: 1,
      },
      {
        name: 'Go: a call in the else branch runs for the rest',
        path: 'a.go',
        code: goFollow(...goLoop('    if id == 1 {', '    } else {', GO_LOAD_IN_BRANCH, '    }')),
        count: 1,
      },
      {
        name: 'Go: a call in the switch default runs for the rest',
        path: 'a.go',
        code: goFollow(...goLoop('    switch id {', '    default:', GO_LOAD_IN_BRANCH, '    }')),
        count: 1,
      },
      {
        name: 'Go: an index loop stepping by one',
        path: 'a.go',
        code: goFollow(...goAll('  for i := 0; i < len(ids); i++ { s.load(ctx, ids[i]) }')),
        count: 1,
      },
      {
        name: 'Go: a goroutine per item',
        path: 'a.go',
        code: goFollow(...goAll('  for _, id := range ids { go func() { s.load(ctx, id) }() }')),
        count: 1,
      },
      {
        name: 'Go: a check that does not return what it found',
        path: 'a.go',
        code: goViaCache('  if _, ok := s.skip[id]; ok { return nil }'),
        count: 1,
      },
      {
        name: 'Go: a check that returns an error, not a held value',
        path: 'a.go',
        code: goViaCache('  if err := s.check(id); err != nil { return err }'),
        count: 1,
      },
      {
        name: 'Go: a check that queries to find the value',
        path: 'a.go',
        code: goViaCache('  if v, ok := s.load(ctx, id); ok { return v }'),
        count: 1,
      },
      {
        name: 'Go, no dialect: a call that reads then inserts names the INSERT and gets the write fix',
        path: 'a.go',
        code: goFile(...GO_APPEND_ROW, ...goLoopCalling('appendRow')),
        ownProject: true,
        dependencies: {},
        count: 1,
        mentions: ['a.go:7', WRITE_FIX],
      },
      {
        name: 'Go, no dialect: a call that reaches a SELECT … FOR UPDATE keeps the read fix',
        path: 'a.go',
        code: goFile(...GO_LOAD_ROW, ...goLoopCalling('loadRow')),
        ownProject: true,
        dependencies: {},
        count: 1,
        mentions: [READ_FIX],
      },
    ],
  },
};
