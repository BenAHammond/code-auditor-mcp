/**
 * A SELECT whose SQL text is a string literal joined to a value the reader
 * cannot follow (`… FROM t WHERE ` + where, directly or as fmt.Sprintf's
 * format) still reads the table its literal part names: whatever the value
 * adds, the statement asks for rows of that table. Real source through the
 * phase model; the `it` names are the card's criteria.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { runPhaseModelOverFiles } from '../phase/phaseModel.js';

const ROOT = '/repo';
const RULES = new Set(['cross-domain/written-never-read']);

/** The tables written-never-read names in a findings list. */
function tables(findings: readonly { message: string }[]): string[] {
  return findings.map((f) => (/Table '([^']+)'/.exec(f.message) ?? [])[1]).sort();
}

/** The tables written-never-read names for a Go store whose methods hold `body`. */
async function goNeverRead(body: string[]): Promise<string[]> {
  const content = [
    'package store',
    '',
    'import (',
    '\t"database/sql"',
    '\t"fmt"',
    '',
    '\t_ "github.com/lib/pq"',
    ')',
    '',
    'type Store struct{ db *sql.DB }',
    '',
    ...body,
    '',
  ].join('\n');
  const { findings } = await runPhaseModelOverFiles([{ path: `${ROOT}/store/store.go`, content }], new Map(), { projectRoot: ROOT, enabledRules: RULES, sqlDialect: 'postgresql' });
  return tables(findings);
}

/** Write one session row. */
const GO_INSERT = [
  '// Save writes a session.',
  'func (s *Store) Save(id string) error {',
  '\t_, err := s.db.Exec("INSERT INTO sessions (id) VALUES ($1)", id)',
  '\treturn err',
  '}',
  '',
];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('a SELECT joined to an unreadable value reads the table its literal names', () => {
  it('Sprintf of a joined literal is a read', async () => {
    const find = [
      '// Find reads a session under a caller-built filter.',
      'func (s *Store) Find(where string, v any) (string, error) {',
      '\tq := fmt.Sprintf(`SELECT id FROM sessions WHERE `+where, 1)',
      '\tvar id string',
      '\terr := s.db.QueryRow(q, v).Scan(&id)',
      '\treturn id, err',
      '}',
    ];
    expect(await goNeverRead([...GO_INSERT, ...find])).toEqual([]);
  });

  it('TypeScript joined literal is a read', async () => {
    const content = [
      "import { Pool } from 'pg';",
      'const db = new Pool();',
      'export async function save(id: string): Promise<void> {',
      "  await db.query('INSERT INTO sessions (id) VALUES ($1)', [id]);",
      '}',
      'export async function find(where: string, args: unknown[]): Promise<unknown> {',
      "  return db.query('SELECT id FROM sessions WHERE ' + where, args);",
      '}',
      '',
    ].join('\n');
    const files = [
      { path: `${ROOT}/package.json`, content: JSON.stringify({ name: 'app', dependencies: { pg: '^8.0.0' } }) },
      { path: `${ROOT}/src/sessions.ts`, content },
    ];
    const { findings } = await runPhaseModelOverFiles(files, new Map(), { projectRoot: ROOT, enabledRules: RULES, sqlDialect: 'postgresql' });
    expect(tables(findings)).toEqual([]);
  });

  it('a table with no read anywhere is still reported', async () => {
    const trail = [
      '// Log writes an audit row.',
      'func (s *Store) Log(id string) error {',
      '\t_, err := s.db.Exec("INSERT INTO trail (id) VALUES ($1)", id)',
      '\treturn err',
      '}',
    ];
    expect(await goNeverRead(trail)).toEqual(['trail']);
  });
});
