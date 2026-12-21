/**
 * The cross-domain lifecycle rules judge tables declared as ORM schema objects
 * by their Drizzle builder access.
 *
 * `db.insert(monitor)`, `.from(monitor)` and `db.query.monitor.findFirst()` are
 * recorded as usage of the table the object declares, so a raw-SQL read of one
 * (here from Go, as in a mixed TypeScript/Go monorepo) is balanced by the
 * builder write, and a table only ever written is reported.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { initializeOrmAdapters } from '../languages/orm/index.js';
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

const jobs: InputFile = {
  path: `${ROOT}/packages/db/jobs.ts`,
  content: `import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
export const jobTable = sqliteTable('job_row', { id: text('id').primaryKey() });
export const auditLog = sqliteTable('audit_log', { id: text('id').primaryKey() });
export const tagTable = sqliteTable('tag_row', { id: text('id').primaryKey() });
export const viewer = sqliteTable('viewer', { id: text('id').primaryKey() });
export const itemTable = sqliteTable('item_row', { id: text('id').primaryKey() });
export const jobRelations = relations(jobTable, ({ many }) => ({ items: many(itemTable) }));
`,
};
const worker: InputFile = {
  path: `${ROOT}/packages/services/worker.ts`,
  content: `import { db } from './db';
import { jobTable, auditLog, tagTable, itemTable } from '../db/jobs';
export async function tag(id: string) {
  await retry(() => db.insert(tagTable).values({ id }));
}
export async function enqueue(id: string) {
  await db.insert(jobTable).values({ id });
  await db.insert(auditLog).values({ id });
}
export async function next() {
  return db.query.jobTable.findFirst({ with: { items: true } });
}
export async function addItem(id: string) {
  await db.insert(itemTable).values({ id });
}
export function ids(seen: Set<string>) {
  return Array.from(seen);
}
`,
};

const tagReader: InputFile = {
  path: `${ROOT}/packages/services/tags.ts`,
  content: `import { db } from './db';
import { tagTable as tags } from '../db/jobs';
export async function all() {
  return db.select().from(tags);
}
`,
};

const auth: InputFile = {
  path: `${ROOT}/apps/web/auth.ts`,
  content: `import { DrizzleAdapter } from '@auth/drizzle-adapter';
import { usersSync as users } from 'drizzle-orm/neon';
import { db } from './db';
import { viewer } from '../../packages/db/jobs';
export const adapter = DrizzleAdapter(db, { usersTable: viewer });
export async function touch(id: string) {
  await db.update(viewer).set({ id }).where(eq(viewer.id, id));
}
export async function people() {
  return db.select().from(users);
}
`,
};

const run = () => runPhaseModelOverFiles([schema, service, goReader, jobs, worker, tagReader, auth], new Map(), { projectRoot: ROOT, enabledRules: RULES });
const about = (findings: readonly { ruleId: string; message: string }[], table: string) =>
  findings.filter((f) => f.message.includes(`'${table}'`));

describe('cross-domain lifecycle rules and ORM-declared tables', () => {
  beforeAll(async () => {
    initializeLanguages();
    await initParsers();
    initializeOrmAdapters();
  });

  it('balances a raw-SQL read with a Drizzle write from a file that imports only the table object', async () => {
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

  it('names the declared table for a binding of another name, read through the relational API', async () => {
    const { findings } = await run();
    expect(about(findings, 'job_row')).toEqual([]);
    expect(about(findings, 'jobTable')).toEqual([]);
  });

  it('reports a table only ever written through the builder', async () => {
    const { findings } = await run();
    expect(about(findings, 'audit_log').map((f) => f.ruleId)).toEqual(['cross-domain/written-never-read']);
  });

  it('does not read Array.from(seen) as a table', async () => {
    const { findings } = await run();
    expect(about(findings, 'seen')).toEqual([]);
  });

  it('reads a renamed import of a table object as its table, and a write inside a callback once', async () => {
    const { findings } = await run();
    expect(about(findings, 'tag_row')).toEqual([]);
    expect(about(findings, 'tags')).toEqual([]);
  });

  it('leaves a table object handed to a library out of the lifecycle rules, and a library table object unnamed', async () => {
    const { findings } = await run();
    expect(about(findings, 'viewer')).toEqual([]);
    expect(about(findings, 'usersSync')).toEqual([]);
    expect(about(findings, 'users')).toEqual([]);
  });

  it('counts a relation target as read when a relational query asks for it', async () => {
    const { findings } = await run();
    expect(about(findings, 'item_row')).toEqual([]);
  });
});
