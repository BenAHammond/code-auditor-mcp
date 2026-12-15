/**
 * The cross-domain lifecycle rules skip tables declared as ORM schema objects.
 *
 * Their reads and writes go through the ORM builder (`db.insert(monitor)`),
 * which the schema-usage extractor does not record, so a raw-SQL read of one
 * (here from Go, as in a mixed TypeScript/Go monorepo) is not evidence that
 * nothing writes it. A table with no ORM declaration keeps the rule.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { runPhaseModelOverFiles } from '../phase/phaseModel.js';
import type { InputFile } from '../phase/types.js';

const ROOT = '/repo';
const RULES = new Set(['cross-domain/read-never-written', 'cross-domain/written-never-read']);

const schema: InputFile = {
  path: `${ROOT}/packages/db/schema.ts`,
  content: `import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
export const monitor = sqliteTable('monitor', { id: text('id').primaryKey() });
export const archive = sqliteTable('archive', { id: text('id').primaryKey() });
`,
};
const service: InputFile = {
  path: `${ROOT}/packages/services/create.ts`,
  content: `import { db } from './db';
import { monitor } from '../db/schema';
export async function create(id: string) {
  await db.insert(monitor).values({ id });
}
`,
};
const goReader: InputFile = {
  path: `${ROOT}/apps/checker/store.go`,
  content: `package checker

import "database/sql"

type Store struct{ db *sql.DB }

func (s *Store) Monitor(id string) *sql.Row {
	return s.db.QueryRow("SELECT id FROM monitor WHERE id = $1", id)
}

func (s *Store) Archived(id string) *sql.Row {
	return s.db.QueryRow("SELECT id FROM archive WHERE id = $1", id)
}

func (s *Store) Ghost(id string) *sql.Row {
	return s.db.QueryRow("SELECT id FROM ghost_rows WHERE id = $1", id)
}
`,
};

const run = () => runPhaseModelOverFiles([schema, service, goReader], new Map(), { projectRoot: ROOT, enabledRules: RULES });
const about = (findings: readonly { ruleId: string; message: string }[], table: string) =>
  findings.filter((f) => f.message.includes(`'${table}'`));

describe('cross-domain lifecycle rules and ORM-declared tables', () => {
  beforeAll(async () => {
    initializeLanguages();
    await initParsers();
  });

  it('does not call an ORM-declared table read-never-written from a raw-SQL read', async () => {
    const { findings } = await run();
    expect(about(findings, 'monitor')).toEqual([]);
  });

  it('still reports a raw-SQL table nothing writes', async () => {
    const { findings } = await run();
    expect(about(findings, 'ghost_rows').map((f) => f.ruleId)).toEqual(['cross-domain/read-never-written']);
  });

  it('still reports an ORM-declared table whose object no file imports (no ORM access exists)', async () => {
    const { findings } = await run();
    expect(about(findings, 'archive').map((f) => f.ruleId)).toEqual(['cross-domain/read-never-written']);
  });
});
