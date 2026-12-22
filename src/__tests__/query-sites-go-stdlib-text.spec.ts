/**
 * A Go query site is a database call, never a standard-library function whose
 * text reads like SQL: `fmt.Errorf("delete rounds: %w", err)` wraps an error
 * and `fmt.Sprintf("SELECT …")` builds a string. Each once counted as a query,
 * so a transaction of three statements, each with its error wrap, was
 * reported as six (an evaluation repo's round store). Real Go source through
 * the phase model.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { runPhaseModelOverFiles } from '../phase/phaseModel.js';

const ROOT = '/repo';

/** too-many-queries' messages for one Go file whose function body is `body`. */
async function tooManyQueries(body: string[]): Promise<string[]> {
  const content = [
    'package store',
    '',
    'import (',
    '\t"context"',
    '\t"database/sql"',
    '\t"fmt"',
    '\t"strings"',
    ')',
    '',
    'type Store struct{ db *sql.DB }',
    '',
    'func (s *Store) Record(ctx context.Context, tx *sql.Tx, id int) error {',
    ...body.map((l) => `\t${l}`),
    '\treturn nil',
    '}',
    '',
  ].join('\n');
  const { findings } = await runPhaseModelOverFiles([{ path: `${ROOT}/store/store.go`, content }], new Map(), {
    projectRoot: ROOT, enabledRules: new Set(['too-many-queries']),
  });
  return findings.map((f) => f.message);
}

/** One statement with its error wrap, whose message starts with the verb. */
function step(verb: string, sql: string): string[] {
  return [
    `if _, err := tx.ExecContext(ctx, \`${sql}\`, id); err != nil {`,
    `\treturn fmt.Errorf("${verb} rounds %d: %w", id, err)`,
    '}',
  ];
}

/** Each statement with the verb its error wrap starts with. */
const STATEMENTS: readonly (readonly [string, string])[] = [
  ['merge', 'INSERT INTO rounds (id) VALUES ($1) ON CONFLICT DO NOTHING'],
  ['delete', 'DELETE FROM rounds WHERE id > $1'],
  ['update', 'UPDATE cases SET round = $1'],
  ['insert', 'INSERT INTO audit (id) VALUES ($1)'],
  ['select', 'SELECT 1 FROM rounds WHERE id = $1'],
  ['delete', 'DELETE FROM audit WHERE id = $1'],
];

/** The first `n` statements, each with its error wrap. */
const steps = (n: number): string[] => STATEMENTS.slice(0, n).flatMap(([verb, sql]) => step(verb, sql));

/** A string built by fmt.Sprintf that no call runs. */
const BUILT_ONLY = ['q := fmt.Sprintf("SELECT id FROM %s", "rounds")', '_ = q'];

/** Six DDL statements each handed through strings.ReplaceAll. */
const THROUGH_STRINGS = Array.from({ length: 6 }, (_, i) => `_, _ = tx.ExecContext(ctx, strings.ReplaceAll("CREATE TABLE t${i} (id int)", "t${i}", "r${i}"))`);

/** Six statements each built in place by fmt.Sprintf. */
const BUILT_IN_PLACE = Array.from({ length: 6 }, (_, i) => `_, _ = tx.ExecContext(ctx, fmt.Sprintf("UPDATE t${i} SET n = n + %d", id))`);

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('a standard-library call whose text reads like SQL is not a query site', () => {
  it('three statements with SQL-verb error wraps are three queries, under the limit', async () => {
    expect(await tooManyQueries([...steps(3), ...BUILT_ONLY])).toEqual([]);
  });

  it('six statements are still six queries, one per line', async () => {
    const lines = [13, 16, 19, 22, 25, 28];
    expect(await tooManyQueries(steps(6))).toEqual([
      `Function 'Record' has 6 queries, exceeding the maximum of 5 (lines ${lines.slice(0, -1).join(', ')} and 28).`,
    ]);
  });

  it('a statement handed through a strings function still counts, once', async () => {
    const [message] = await tooManyQueries(THROUGH_STRINGS);
    expect(message).toMatch(/^Function 'Record' has 6 queries/);
  });

  it('a statement built in place by fmt.Sprintf is one query', async () => {
    const [message] = await tooManyQueries(BUILT_IN_PLACE);
    expect(message).toMatch(/^Function 'Record' has 6 queries/);
  });
});
