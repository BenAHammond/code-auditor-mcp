/**
 * multi-table-write: a function whose every write runs on a handle it was
 * handed (a parameter, or a field destructured from one) leaves the atomic
 * unit to its caller, who opened the transaction or chose not to. Reporting
 * the callee, and telling it to make its writes atomic, points at the wrong
 * place. The handle must be a transaction (its type or name says so): a handed
 * database is not one. A helper writing on the same transaction keeps the unit;
 * a helper writing on plain `db` breaks it. Writes inside the function's own
 * `db.transaction(...)` are one unit too. Writes on a module-level `db` are
 * still reported. Real source through
 * the phase model; the `it` names are the card's criteria.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { initializeOrmAdapters } from '../languages/orm/index.js';
import { runPhaseModelOverFiles } from '../phase/phaseModel.js';
import type { InputFile } from '../phase/types.js';

const ROOT = '/repo';
const RULES = new Set(['cross-domain/multi-table-write']);

const schema: InputFile = {
  path: `${ROOT}/packages/db/schema.ts`,
  content: `import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
export const a = sqliteTable('a', { id: text('id').primaryKey() });
export const b = sqliteTable('b', { id: text('id').primaryKey() });
export const c = sqliteTable('c', { id: text('id').primaryKey() });
export const d = sqliteTable('d', { id: text('id').primaryKey() });
`,
};

/** The four inserts, each on `handle`. */
function inserts(handle: string): string {
  return ['a', 'b', 'c', 'd'].map((t) => `  await ${handle}.insert(${t}).values({ id });`).join('\n');
}

/** The functions multi-table-write names for one service file. */
async function reported(body: string): Promise<string[]> {
  const service: InputFile = {
    path: `${ROOT}/packages/services/write.ts`,
    content: `import { db, type Transaction } from './db';
import { a, b, c, d } from '../db/schema';
${body}
`,
  };
  const { findings } = await runPhaseModelOverFiles([schema, service], new Map(), { projectRoot: ROOT, enabledRules: RULES, sqlDialect: 'sqlite' });
  return findings.map((f) => f.symbol ?? '').sort();
}

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  initializeOrmAdapters();
});

describe('multi-table-write: writes on a handed or opened transaction are one unit', () => {
  it('writes through a passed transaction are not reported', async () => {
    expect(await reported(`export async function f(tx: Transaction, id: string) {\n${inserts('tx')}\n}`)).toEqual([]);
  });

  it('writes through a handle destructured from a parameter are not reported', async () => {
    const body = `export async function f(args: { tx: Transaction; id: string }) {\n  const { tx, id } = args;\n${inserts('tx')}\n}`;
    expect(await reported(body)).toEqual([]);
  });

  it('writes inside db.transaction are not reported', async () => {
    const body = `export async function f(id: string) {\n  await db.transaction(async (tx) => {\n${inserts('tx')}\n  });\n}`;
    expect(await reported(body)).toEqual([]);
  });

  it('plain db writes are still reported', async () => {
    expect(await reported(`export async function f(id: string) {\n${inserts('db')}\n}`)).toEqual(['f']);
  });

  it('a handed database that is not a transaction is still reported', async () => {
    expect(await reported(`export async function f(db: Database, id: string) {\n${inserts('db')}\n}`)).toEqual(['f']);
  });

  it('a helper writing on the same transaction keeps the unit', async () => {
    const body = `async function audit(tx: Transaction, id: string) {\n  await tx.insert(c).values({ id });\n  await tx.insert(d).values({ id });\n}\nexport async function f(tx: Transaction, id: string) {\n  await tx.insert(a).values({ id });\n  await tx.insert(b).values({ id });\n  await audit(tx, id);\n}`;
    expect(await reported(body)).toEqual([]);
  });

  it('a helper writing on plain db breaks the unit', async () => {
    const body = `async function audit(id: string) {\n  await db.insert(c).values({ id });\n  await db.insert(d).values({ id });\n}\nexport async function f(tx: Transaction, id: string) {\n  await tx.insert(a).values({ id });\n  await tx.insert(b).values({ id });\n  await audit(id);\n}`;
    expect(await reported(body)).toEqual(['f']);
  });

  it('a database reached through a handed request context is still reported', async () => {
    const body = `export async function f(c: { env: { DB: Database } }, id: string) {\n${inserts('c.env.DB')}\n}`;
    expect(await reported(body)).toEqual(['f']);
  });

  it('a function mixing handed-handle writes and plain db writes is still reported', async () => {
    const body = `export async function f(tx: Transaction, id: string) {\n  await tx.insert(a).values({ id });\n  await tx.insert(b).values({ id });\n  await db.insert(c).values({ id });\n  await db.insert(d).values({ id });\n}`;
    expect(await reported(body)).toEqual(['f']);
  });
});

/** The functions multi-table-write names for one Go store. */
async function reportedGo(body: string): Promise<string[]> {
  const store: InputFile = {
    path: `${ROOT}/store/store.go`,
    content: `package store

import (
	"context"
	"database/sql"

	_ "github.com/lib/pq"
)

type Store struct{ db *sql.DB }

${body}
`,
  };
  const { findings } = await runPhaseModelOverFiles([store], new Map(), { projectRoot: ROOT, enabledRules: RULES, sqlDialect: 'postgresql' });
  return findings.map((f) => f.symbol ?? '').sort();
}

/** Four inserts on `handle`, one per table. */
function goInserts(handle: string): string {
  return ['a', 'b', 'c', 'd'].map((t) => `\t${handle}.ExecContext(ctx, "INSERT INTO t_${t} (id) VALUES ($1)", id)`).join('\n');
}

describe('multi-table-write: Go writes on a handed *sql.Tx', () => {
  it('writes through a passed *sql.Tx are not reported', async () => {
    expect(await reportedGo(`func save(ctx context.Context, tx *sql.Tx, id string) {\n${goInserts('tx')}\n}`)).toEqual([]);
  });

  it('writes through a passed *sql.DB are still reported', async () => {
    expect(await reportedGo(`func save(ctx context.Context, db *sql.DB, id string) {\n${goInserts('db')}\n}`)).toEqual(['save']);
  });

  it('writes on the store\'s own db field are still reported', async () => {
    expect(await reportedGo(`func (s *Store) Save(ctx context.Context, id string) {\n${goInserts('s.db')}\n}`)).toEqual(['Save']);
  });
});
