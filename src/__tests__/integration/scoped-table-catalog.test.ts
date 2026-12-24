/**
 * A scoped run's table catalog holds only the DDL in scope, so "no migration
 * creates this table" is not established there: unknown-table withholds its
 * verdict and says so in a `partial-table-catalog` diagnostic, while a full
 * audit of the same project still judges every reference.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAudit } from '../../auditRunner.js';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';

type Violation = { rule?: string; file: string; line?: number; message: string };
type Diagnostic = { kind?: string; message?: string; file?: string };
type Result = { analyzerResults?: Record<string, { violations?: Violation[] }>; metadata?: { diagnostics?: Diagnostic[] } };

let dir = '';

/** A query file reading `orders`, `customers` and the misspelt `orderz`. */
const REPO = `import Database from 'better-sqlite3';

const db = new Database('app.db');

/** Reads an order. */
export function getOrder(id: number) {
  return db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
}

/** Reads a customer. */
export function getCustomer(id: number) {
  return db.prepare('SELECT * FROM customers WHERE id = ?').get(id);
}

/** Reads an order through a typo. */
export function getOrderTypo(id: number) {
  return db.prepare('SELECT * FROM orderz WHERE id = ?').get(id);
}
`;

/** The unknown-table findings of a result, as table names. */
const unknownTables = (result: Result): string[] =>
  Object.values(result.analyzerResults ?? {})
    .flatMap((a) => a.violations ?? [])
    .filter((v) => v.rule === 'unknown-table')
    .map((v) => /unknown table '([^']+)'/.exec(v.message)?.[1] ?? v.message)
    .sort();

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-scoped-catalog-')));
  mkdirSync(join(dir, 'migrations'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'shop', dependencies: { 'better-sqlite3': '^11.0.0' } }));
  writeFileSync(join(dir, 'migrations', '001_init.sql'), 'CREATE TABLE orders (id INTEGER PRIMARY KEY, total INTEGER);\nCREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT);\n');
  writeFileSync(join(dir, 'migrations', '002_audit.sql'), 'CREATE TABLE audit_log (id INTEGER PRIMARY KEY, msg TEXT);\n');
  writeFileSync(join(dir, 'src', 'repo.ts'), REPO);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('unknown-table on a scoped run', () => {
  it('withholds the verdict when the creating migration is outside the scope, and says so', async () => {
    const scope = [join(dir, 'src', 'repo.ts'), join(dir, 'migrations', '002_audit.sql')];
    const result = (await runAudit({ projectRoot: dir, scope, writeToLedger: false } as never)) as Result;
    expect(unknownTables(result)).toEqual([]);
    const partial = (result.metadata?.diagnostics ?? []).filter((d) => d.kind === 'partial-table-catalog');
    expect(partial.map((d) => /'([^']+)'/.exec(d.message ?? '')?.[1]).sort()).toEqual(['customers', 'orders', 'orderz']);
    expect(partial[0].message).toContain('Run a full audit to decide.');
  });

  it('a full audit still reports the table no migration creates, and only that one', async () => {
    const result = (await runAudit({ projectRoot: dir, writeToLedger: false } as never)) as Result;
    expect(unknownTables(result)).toEqual(['orderz']);
  });
});
