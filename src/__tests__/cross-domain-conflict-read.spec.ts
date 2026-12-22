/**
 * An INSERT that skips on conflict (`ON CONFLICT … DO NOTHING`, MySQL
 * `INSERT IGNORE`, SQLite `INSERT OR IGNORE`) or returns the merged row of an
 * upsert tells the app about the rows already there, but only when the app
 * reads what the call returns: a claim that checks its affected-row count
 * reads its table, a dedupe write that throws the count away writes only. An
 * upsert that returns nothing, or a plain insert, stays a write. Real source
 * through the phase model; the `it` names are the card's criteria.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { runPhaseModelOverFiles } from '../phase/phaseModel.js';

const ROOT = '/repo';
const RULES = new Set(['cross-domain/written-never-read']);
const PQ = 'github.com/lib/pq';
const MYSQL = 'github.com/go-sql-driver/mysql';

/** How a call's result is handled: its affected-row count read, or thrown away. */
type Outcome = 'read' | 'discarded';

/** The tables written-never-read names in a findings list. */
function tables(findings: readonly { message: string }[]): string[] {
  return findings.map((f) => (/Table '([^']+)'/.exec(f.message) ?? [])[1]).sort();
}

/** The tables written-never-read names when `statement` is a Go store's only SQL. */
async function goNeverRead(statement: string, outcome: Outcome, driver = PQ): Promise<string[]> {
  const call = `s.db.Exec(\`${statement}\`, k)`;
  const body = outcome === 'read'
    ? [`res, err := ${call}`, 'if err != nil {', '\treturn false, err', '}', 'n, err := res.RowsAffected()', 'return n == 1, err']
    : [`_, err := ${call}`, 'return false, err'];
  const content = [
    'package store',
    `import ("database/sql"; _ "${driver}")`,
    'type Store struct{ db *sql.DB }',
    'func (s *Store) Write(k string) (bool, error) {',
    ...body.map((l) => `\t${l}`),
    '}',
    '',
  ].join('\n');
  // The corpus dialect follows the driver, as the audit names it from go.mod.
  const sqlDialect = driver === MYSQL ? 'mysql' : 'postgresql';
  const { findings } = await runPhaseModelOverFiles([{ path: `${ROOT}/store/store.go`, content }], new Map(), { projectRoot: ROOT, enabledRules: RULES, sqlDialect });
  return tables(findings);
}

/** The tables written-never-read names when a TypeScript D1 handler runs `statement`. */
async function tsNeverRead(statement: string, outcome: Outcome): Promise<string[]> {
  const run = `db.prepare(\`${statement}\`).bind(id).run()`;
  const body = outcome === 'read'
    ? [`const info = await ${run};`, 'return info.meta.changes === 1;']
    : [`await ${run};`, 'return true;'];
  const content = [
    'interface Env { DB: D1Database }',
    'export async function claim(env: Env, id: string): Promise<boolean> {',
    '  const db = env.DB;',
    ...body.map((l) => `  ${l}`),
    '}',
    '',
  ].join('\n');
  const files = [
    { path: `${ROOT}/wrangler.toml`, content: '[[d1_databases]]\nbinding = "DB"\n' },
    { path: `${ROOT}/src/claim.ts`, content },
  ];
  const { findings } = await runPhaseModelOverFiles(files, new Map(), { projectRoot: ROOT, enabledRules: RULES, sqlDialect: 'sqlite' });
  return tables(findings);
}

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('an insert whose outcome the app reads, and that tells it about existing rows, reads its table', () => {
  it('claim insert is a read', async () => {
    expect(await goNeverRead('INSERT INTO claims (event_id) VALUES ($1) ON CONFLICT (event_id) DO NOTHING', 'read')).toEqual([]);
  });

  it('MySQL INSERT IGNORE is a read', async () => {
    expect(await goNeverRead('INSERT INTO seen (k) VALUES (?)', 'read', MYSQL)).toEqual(['seen']); // control: the plain insert is seen
    expect(await goNeverRead('INSERT IGNORE INTO seen (k) VALUES (?)', 'read', MYSQL)).toEqual([]);
  });

  it('an upsert that returns rows is a read', async () => {
    expect(await goNeverRead('INSERT INTO counters (k, n) VALUES ($1, 1) ON CONFLICT (k) DO UPDATE SET n = counters.n + 1 RETURNING n', 'read')).toEqual([]);
  });

  it('a SQLite INSERT OR IGNORE whose changes are read is a read', async () => {
    expect(await tsNeverRead('INSERT INTO claims (id) VALUES (?)', 'read')).toEqual(['claims']); // control: the plain insert is seen
    expect(await tsNeverRead('INSERT OR IGNORE INTO claims (id) VALUES (?)', 'read')).toEqual([]);
  });
});

describe('an insert whose outcome is thrown away, or that learns nothing, stays a write', () => {
  it('a DO NOTHING insert whose affected-row count is thrown away stays a write', async () => {
    expect(await goNeverRead('INSERT INTO claims (event_id) VALUES ($1) ON CONFLICT (event_id) DO NOTHING', 'discarded')).toEqual(['claims']);
  });

  it('a bare SQLite INSERT OR IGNORE stays a write', async () => {
    expect(await tsNeverRead('INSERT OR IGNORE INTO telemetry (id) VALUES (?)', 'discarded')).toEqual(['telemetry']);
  });

  it('an upsert that returns nothing stays a write', async () => {
    expect(await goNeverRead('INSERT INTO counters (k, n) VALUES ($1, 1) ON CONFLICT (k) DO UPDATE SET n = counters.n + 1', 'read')).toEqual(['counters']);
  });

  it('a plain insert returning its new id stays a write', async () => {
    expect(await goNeverRead('INSERT INTO events (id) VALUES ($1) RETURNING id', 'read')).toEqual(['events']);
  });

  it('plain insert is still a write only', async () => {
    expect(await goNeverRead('INSERT INTO events (id) VALUES ($1)', 'read')).toEqual(['events']);
  });
});
