/**
 * The one-sided table lifecycle findings say what to do, and a table the
 * project declares as written elsewhere (`schema.knownTables`) is not reported
 * as read but never written. The `describe` blocks are the card's criteria.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { runPhaseModelOverFiles } from '../phase/phaseModel.js';
import type { InputFile } from '../phase/types.js';

const ROOT = '/repo';
const RULES = new Set(['cross-domain/read-never-written', 'cross-domain/written-never-read']);

const store: InputFile = {
  path: `${ROOT}/store/store.go`,
  content: `package store

import "database/sql"

type Store struct{ db *sql.DB }

func (s *Store) Notes(id string) *sql.Row {
	return s.db.QueryRow("SELECT body FROM warehouse_notes WHERE id = $1", id)
}

func (s *Store) Record(id string) error {
	_, err := s.db.Exec("INSERT INTO access_events (id) VALUES ($1)", id)
	return err
}
`,
};

/** The lifecycle findings, with `knownTables` declared or not. */
async function findings(knownTables: string[] = []) {
  const externalTables = knownTables.map((name) => ({ name, source: 'external-config', columns: [] as string[] }));
  const { findings: out } = await runPhaseModelOverFiles([store], new Map(), { projectRoot: ROOT, enabledRules: RULES, externalTables });
  return out;
}

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('declared external table not reported', () => {
  it('a table listed in schema.knownTables raises no read-never-written finding', async () => {
    expect((await findings(['warehouse_notes'])).filter((f) => f.ruleId === 'cross-domain/read-never-written')).toEqual([]);
  });
});

describe('read-never-written says what to do', () => {
  it('names knownTables for a table another system writes, else adding the write or removing the read', async () => {
    const found = (await findings()).filter((f) => f.ruleId === 'cross-domain/read-never-written');
    expect(found).toHaveLength(1);
    expect(found[0].suggestion).toBe(
      "If another system writes 'warehouse_notes' (a warehouse load, another service), list it in `schema.knownTables` in .codeauditor.json so it is treated as external. Otherwise add the code that writes it, or remove the read.",
    );
  });
});

describe('written-never-read says what to do', () => {
  it('says excluded files are not read and how to dismiss a deliberate write-only table', async () => {
    const found = (await findings()).filter((f) => f.ruleId === 'cross-domain/written-never-read');
    expect(found).toHaveLength(1);
    expect(found[0].suggestion).toContain('Files excluded from the audit (excludePaths, such as tests) are not read');
    expect(found[0].suggestion).toContain('If the table is deliberately write-only (an audit log, an event trail), dismiss this finding with that reason');
  });
});
