/**
 * loop-query exempts re-running a statement prepared outside the loop (§13.1,
 * `isHoistedStatementReRun`): prepare-once/execute-many is already the fix the
 * rule would ask for. Go spells the prepare `db.Prepare` and binds it with
 * `stmt, err := …`, so the exemption has to read both the Go declaration and
 * the capitalised method name. A real per-item `db.Query` in a loop still fires.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initParsers, initializeLanguages } from '../languages/index.js';
import { runLoopQueriesSlice } from '../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** The line of each loop-query finding in one Go file. */
async function loopQueryLines(code: string): Promise<number[]> {
  const fresh = await runLoopQueriesSlice([{ path: 'store.go', content: code }], undefined, 'postgresql');
  return fresh.filter((f) => f.ruleId === 'loop-query').map((f) => f.line).sort((a, b) => a - b);
}

const HOISTED = `package p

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
`;

const HOISTED_IN_METHOD = `package p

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
`;

const PER_ITEM = `package p

import "database/sql"

func LoadEach(db *sql.DB, ids []int) error {
	for _, id := range ids {
		if _, err := db.Query("SELECT name FROM people WHERE id = $1", id); err != nil {
			return err
		}
	}
	return nil
}
`;

describe('Go loop-query and a statement prepared before the loop', () => {
  it('Go prepared statement re-run is exempt', async () => {
    expect(await loopQueryLines(HOISTED)).toEqual([]);
  });

  it('a statement prepared before the loop in a Go method is exempt', async () => {
    expect(await loopQueryLines(HOISTED_IN_METHOD)).toEqual([]);
  });

  it('a real Go per-item query still fires', async () => {
    expect(await loopQueryLines(PER_ITEM)).toEqual([7]);
  });
});
