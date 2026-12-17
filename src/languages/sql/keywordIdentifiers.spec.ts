import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { quoteKeywordIdentifiers } from './keywordIdentifiers.js';
import { PG_UNRESERVED_KEYWORDS } from './pgUnreservedKeywords.generated.js';
import { parseSql, extractTableNames } from './sqlAst.js';

describe('quoteKeywordIdentifiers', () => {
  it.each([
    ['SELECT id, at FROM t', 'SELECT id, "at" FROM t'],
    ['INSERT INTO t (org_id, at) VALUES ($1, $2)', 'INSERT INTO t (org_id, "at") VALUES ($1, $2)'],
    ['UPDATE t SET at = $1 WHERE id = $2', 'UPDATE t SET "at" = $1 WHERE id = $2'],
    ['SELECT g.at FROM t g WHERE g.at > $1', 'SELECT g."at" FROM t g WHERE g."at" > $1'],
    ['SELECT id FROM t ORDER BY At DESC', 'SELECT id FROM t ORDER BY "at" DESC'],
    ['CREATE TABLE g (at timestamptz NOT NULL, local text)', 'CREATE TABLE g ("at" timestamptz NOT NULL, "local" text)'],
    ['ALTER TABLE g ADD COLUMN at timestamptz', 'ALTER TABLE g ADD COLUMN "at" timestamptz'],
  ])('quotes a keyword standing as a column: %s', (input, expected) => {
    expect(quoteKeywordIdentifiers(input)).toBe(expected);
  });

  it.each([
    'SELECT id FROM t ORDER BY id NULLS LAST',
    'CREATE TABLE c (p UUID REFERENCES p (id) ON DELETE CASCADE ON UPDATE SET NULL)',
    'SELECT row_number() OVER (PARTITION BY org_id ORDER BY id) FROM t',
    "SELECT created AT TIME ZONE 'UTC' FROM t",
    'SET LOCAL statement_timeout = 5',
    'DELETE FROM t WHERE id = $1',
    "SELECT 'at, local' FROM t",
    'SELECT $body$ at $body$ FROM t',
    'SELECT schema.version(1) FROM t',
    'CREATE TABLE r (during tstzrange, EXCLUDE USING gist (during WITH &&))',
  ])('leaves a keyword doing its grammatical job, or quoted text, alone: %s', (input) => {
    expect(quoteKeywordIdentifiers(input)).toBe(input);
  });

  it('keeps the upsert clause structural while quoting its keyword column', () => {
    expect(quoteKeywordIdentifiers('INSERT INTO t (k, at) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET at = EXCLUDED.at'))
      .toBe('INSERT INTO t (k, "at") VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET "at" = EXCLUDED."at"');
  });
});

describe('parseSql reads a statement whose column is a Postgres non-reserved keyword', () => {
  it.each([
    'SELECT gizmo_id, at FROM gizmo_log WHERE org_id = $1',
    'INSERT INTO gizmo_log (org_id, gizmo_id, at) VALUES ($1, $2, $3)',
    'UPDATE gizmo_log SET at = $1 WHERE org_id = $2',
    'SELECT id, global, local, session FROM gizmo_log',
    'CREATE TABLE gizmo_log (org_id UUID NOT NULL, at TIMESTAMPTZ NOT NULL)',
    'ALTER TABLE gizmo_log ADD COLUMN at TIMESTAMPTZ',
  ])('%s', (sql) => {
    const r = parseSql(sql, 'postgresql');
    expect(r.ok).toBe(true);
    if (r.ok) expect(extractTableNames(r.ast)).toEqual(['gizmo_log']);
  });

  it('every non-reserved keyword parses as a column in a select, an insert and an update', () => {
    const rejected = [...PG_UNRESERVED_KEYWORDS].filter((w) =>
      [`SELECT id, ${w} FROM t WHERE org_id = $1`, `INSERT INTO t (org_id, ${w}) VALUES ($1, $2)`, `UPDATE t SET ${w} = $1 WHERE id = $2`]
        .some((sql) => !parseSql(sql, 'postgresql').ok));
    expect(rejected).toEqual([]);
  });
});

/** The generated list is PostgreSQL's own: regenerating from the installed
 *  server headers reproduces it. Needs `pg_config`; without it there is no
 *  authority to compare against. */
const serverInclude = (() => {
  try { return execFileSync('pg_config', ['--includedir-server'], { encoding: 'utf-8' }).trim(); } catch { return null; }
})();
const kwlist = serverInclude ? path.join(serverInclude, 'parser', 'kwlist.h') : null;

describe.skipIf(!kwlist || !existsSync(kwlist))('pgUnreservedKeywords.generated.ts identity', () => {
  it('regenerating from kwlist.h reproduces the checked-in list', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ca-pgkw-'));
    try {
      const out = path.join(dir, 'kw.ts');
      const script = path.join(__dirname, '..', '..', '..', 'scripts', 'generate-pg-keywords.mjs');
      execFileSync(process.execPath, [script, kwlist!, out], { encoding: 'utf-8' });
      const words = (text: string) => [...text.matchAll(/^ {2}'([a-z_]+)',$/gm)].map((m) => m[1]);
      const fresh = words(readFileSync(out, 'utf-8'));
      expect(fresh.length).toBeGreaterThan(100);
      expect(fresh).toEqual([...PG_UNRESERVED_KEYWORDS]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
