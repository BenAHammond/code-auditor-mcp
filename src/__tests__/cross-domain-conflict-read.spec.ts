/**
 * An INSERT that skips on conflict (`ON CONFLICT … DO NOTHING`, MySQL
 * `INSERT IGNORE`) or returns the merged row of an upsert tells the app about
 * the rows already there, so it reads its table: a claim table written only
 * that way is not reported written-never-read. An upsert that only folds the old row into the new one
 * gives the app nothing back and stays a write. Real Go source through the
 * phase model; the `it` names are the card's criteria.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { runPhaseModelOverFiles } from '../phase/phaseModel.js';

const ROOT = '/repo';
const RULES = new Set(['cross-domain/written-never-read']);

/** The tables written-never-read names when `statement` is the store's only SQL. */
async function neverReadTables(statement: string, driver = 'github.com/lib/pq'): Promise<string[]> {
  const content = [
    'package store',
    `import ("database/sql"; _ "${driver}")`,
    'type Store struct{ db *sql.DB }',
    'func (s *Store) Write(k string) error {',
    `\t_, err := s.db.Exec(\`${statement}\`, k)`,
    '\treturn err',
    '}',
    '',
  ].join('\n');
  // The corpus dialect follows the driver, as the audit names it from go.mod.
  const sqlDialect = driver.includes('mysql') ? 'mysql' : 'postgresql';
  const { findings } = await runPhaseModelOverFiles([{ path: `${ROOT}/store/store.go`, content }], new Map(), { projectRoot: ROOT, enabledRules: RULES, sqlDialect });
  return findings.map((f) => (/Table '([^']+)'/.exec(f.message) ?? [])[1]).sort();
}

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('an insert that tells the app about existing rows reads its table', () => {
  it('claim insert is a read', async () => {
    expect(await neverReadTables('INSERT INTO claims (event_id) VALUES ($1) ON CONFLICT (event_id) DO NOTHING')).toEqual([]);
  });

  it('MySQL INSERT IGNORE is a read', async () => {
    const mysql = 'github.com/go-sql-driver/mysql';
    expect(await neverReadTables('INSERT INTO seen (k) VALUES (?)', mysql)).toEqual(['seen']); // control: the plain insert is seen
    expect(await neverReadTables('INSERT IGNORE INTO seen (k) VALUES (?)', mysql)).toEqual([]);
  });

  it('an upsert that returns rows is a read', async () => {
    expect(await neverReadTables('INSERT INTO counters (k, n) VALUES ($1, 1) ON CONFLICT (k) DO UPDATE SET n = counters.n + 1 RETURNING n')).toEqual([]);
  });

  it('an upsert that returns nothing stays a write', async () => {
    expect(await neverReadTables('INSERT INTO counters (k, n) VALUES ($1, 1) ON CONFLICT (k) DO UPDATE SET n = counters.n + 1')).toEqual(['counters']);
  });

  it('a plain insert returning its new id stays a write', async () => {
    expect(await neverReadTables('INSERT INTO events (id) VALUES ($1) RETURNING id')).toEqual(['events']);
  });

  it('plain insert is still a write only', async () => {
    expect(await neverReadTables('INSERT INTO events (id) VALUES ($1)')).toEqual(['events']);
  });
});
