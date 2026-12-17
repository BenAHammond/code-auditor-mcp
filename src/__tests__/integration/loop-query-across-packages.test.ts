/**
 * loop-query across Go packages, end to end through the CLI: a loop in package
 * api reaches the query package store runs, resolved through go.mod and the
 * import; a loop that only collects ids for one batched call is clean.
 * Integration suite: spawns the CLI (dist/cli.js).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

const CLI = path.resolve(__dirname, '../../../dist/cli.js');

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

describe('loop-query across Go packages', () => {
  let dir: string;
  let findings: Array<{ file: string; line: number; message: string }>;

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-loop-calls-')));
    const project = path.join(dir, 'project');
    for (const [file, lines] of Object.entries(FILES)) {
      mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
      writeFileSync(path.join(project, file), lines.join('\n'));
    }
    const out = path.join(dir, 'out');
    spawnSync(process.execPath, [CLI, 'audit', '-p', '.', '-f', 'json', '-o', out], {
      cwd: project,
      timeout: 60_000,
      env: { ...process.env, CODE_AUDITOR_DATA_DIR: path.join(dir, 'data'), CODE_AUDITOR_TELEMETRY: '0' },
    });
    const report = JSON.parse(readFileSync(path.join(out, 'audit-report.json'), 'utf8'));
    findings = (Object.values(report.analyzerResults) as Array<{ violations?: any[] }>)
      .flatMap((r) => r.violations ?? [])
      .filter((v) => v.rule === 'loop-query')
      .map((v) => ({ file: path.relative(project, v.file), line: v.line, message: v.message }));
  }, 90_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('names the call in one package and the query in the other, and leaves the batched call alone', () => {
    expect(findings).toEqual([
      { file: 'api/each.go', line: 6, message: expect.stringContaining('Store.Get, query at store/store.go:5') },
    ]);
  });
});
