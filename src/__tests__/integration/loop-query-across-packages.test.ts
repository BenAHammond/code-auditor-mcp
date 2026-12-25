/**
 * loop-query across Go packages, end to end through the CLI: a loop in package
 * api reaches the query package store runs, resolved through go.mod and the
 * import; a loop that only collects ids for one batched call is clean. A call
 * through an interface reaches only the types whose method signature matches
 * the interface's, types included.
 * Integration suite: runs the CLI in-process (test/hermetic/cliAudit.ts).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { auditJson } from '../../../test/hermetic/cliAudit.js';

const FILES: Record<string, string[]> = {
  'go.mod': ['module example.com/app', '', 'go 1.22'],
  'store/store.go': [
    'package store',
    'import ("context"; "database/sql")',
    'type Store struct { db *sql.DB }',
    'func (s *Store) Get(ctx context.Context, id int) error {',
    '  return s.db.QueryRowContext(ctx, "SELECT name FROM users WHERE id = $1", id).Err()',
    '}',
    'func (s *Store) GetMany(ctx context.Context, ids []int) (*sql.Rows, error) {',
    '  return s.db.QueryContext(ctx, "SELECT name FROM users WHERE id = ANY($1)", ids)',
    '}',
  ],
  'api/each.go': [
    'package api',
    'import ("context"; "example.com/app/store")',
    'type API struct { Store *store.Store }',
    'func (a *API) Each(ctx context.Context, ids []int) {',
    '  for _, id := range ids {',
    '    a.Store.Get(ctx, id)',
    '  }',
    '}',
  ],
  'api/batched.go': [
    'package api',
    'import "context"',
    'func (a *API) Batched(ctx context.Context, users []User) {',
    '  ids := []int{}',
    '  for _, u := range users {',
    '    ids = append(ids, u.ID)',
    '  }',
    '  a.Store.GetMany(ctx, ids)',
    '}',
    'type User struct { ID int }',
  ],
};

/** Audit a Go project in a scratch dir; its loop-query findings, project-relative. */
async function loopQueries(files: Record<string, string[]>, dir: string): Promise<Array<{ file: string; line: number; message: string }>> {
  const project = path.join(dir, 'project');
  for (const [file, lines] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
    writeFileSync(path.join(project, file), lines.join('\n'));
  }
  const out = path.join(dir, 'out');
  await auditJson(project, out, { CODE_AUDITOR_DATA_DIR: path.join(dir, 'data') });
  const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf8'));
  type Violation = { rule: string; file: string; line: number; message: string };
  return (Object.values(report.analyzerResults) as Array<{ violations?: Violation[] }>)
    .flatMap((r) => r.violations ?? [])
    .filter((v) => v.rule === 'loop-query')
    .map((v) => ({ file: path.relative(project, v.file), line: v.line, message: v.message }));
}

describe('loop-query across Go packages', () => {
  let dir: string;
  let findings: Array<{ file: string; line: number; message: string }>;

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-loop-calls-')));
    findings = await loopQueries(FILES, dir);
  }, 90_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('names the call in one package and the query in the other, and leaves the batched call alone', () => {
    expect(findings).toEqual([
      { file: 'api/each.go', line: 6, message: expect.stringContaining('Store.Get, query at store/store.go:5') },
    ]);
  });
});

// `svc.Finder.Find` takes a `Query`; `prompts.Resolver.Find` takes a `string`
// and runs a query, so it cannot stand behind `Finder` (Go requires identical
// signatures) and the loop over `Find` is clean. `Loader.Load`'s implementer
// writes the same parameter as `svc.Query` and does stand behind it.
const INTERFACE_FILES: Record<string, string[]> = {
  'go.mod': ['module example.com/app', '', 'go 1.22'],
  'svc/svc.go': [
    'package svc',
    'import "context"',
    'type Query struct { Term string }',
    'type Finder interface { Find(context.Context, Query) (string, error) }',
    'type Loader interface { Load(context.Context, Query) error }',
    'type Service struct { f Finder; l Loader }',
    'func (s *Service) FindAll(ctx context.Context, qs []Query) {',
    '  for _, q := range qs {',
    '    s.f.Find(ctx, q)',
    '  }',
    '}',
    'func (s *Service) LoadAll(ctx context.Context, qs []Query) {',
    '  for _, q := range qs {',
    '    s.l.Load(ctx, q)',
    '  }',
    '}',
  ],
  'terms/terms.go': [
    'package terms',
    'import ("context"; "example.com/app/svc")',
    'type Index struct{ terms []string }',
    'func (i *Index) Find(_ context.Context, q svc.Query) (string, error) { return q.Term, nil }',
  ],
  'prompts/prompts.go': [
    'package prompts',
    'import ("context"; "database/sql")',
    'type Resolver struct{ DB *sql.DB }',
    'func (r Resolver) Find(ctx context.Context, actor string) (string, error) {',
    '  var text string',
    '  err := r.DB.QueryRowContext(ctx, "SELECT text FROM prompts WHERE actor = $1", actor).Scan(&text)',
    '  return text, err',
    '}',
  ],
  'cache/cache.go': [
    'package cache',
    'import ("context"; "database/sql"; "example.com/app/svc")',
    'type Store struct{ DB *sql.DB }',
    'func (s *Store) Load(ctx context.Context, q svc.Query) error {',
    '  return s.DB.QueryRowContext(ctx, "SELECT 1 FROM terms WHERE term = $1", q.Term).Err()',
    '}',
  ],
};

describe('loop-query through a Go interface', () => {
  let dir: string;
  let findings: Array<{ file: string; line: number; message: string }>;

  beforeAll(async () => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-loop-iface-')));
    findings = await loopQueries(INTERFACE_FILES, dir);
  }, 90_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('follows the call only to methods whose parameter types match the interface', () => {
    expect(findings).toEqual([
      { file: 'svc/svc.go', line: 14, message: expect.stringContaining('Store.Load, query at cache/cache.go:5') },
    ]);
  });
});
