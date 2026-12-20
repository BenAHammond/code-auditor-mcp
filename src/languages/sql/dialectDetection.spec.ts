/**
 * Spec 70 — dialect detection pins. One fixture per ecosystem (pg/neon →
 * postgres, mysql2 → mysql, better-sqlite3 → sqlite, D1 binding → sqlite), plus
 * the undetermined case (no driver) and the ambiguous case (two drivers). Each
 * proves the *real pipeline* dialect — derived from the dependency manifest, not
 * a config string — so the twelve SQL-content sites get a dialect without Ben
 * naming one, and an undetermined repo abstains loudly instead of reading empty
 * facts as clean.
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { detectDialect, goDirectRequirements, NO_DRIVER_REASON } from './dialectDetection.js';

const tmpDirs: string[] = [];

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Write a package.json (+ optional wrangler.toml) into a fresh temp dir. */
function project(pkg: { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }, wrangler?: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'dialect-detect-'));
  tmpDirs.push(dir);
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg));
  if (wrangler !== undefined) {
    writeFileSync(path.join(dir, 'wrangler.toml'), wrangler);
  }
  return dir;
}

describe('detectDialect — dependency-manifest dialect detection', () => {
  it('detects postgres from `pg`', () => {
    expect(detectDialect(project({ dependencies: { pg: '^8.16.3' } }))).toEqual({
      dialect: 'postgresql',
      reason: null,
    });
  });

  it('detects postgres from `@neondatabase/serverless`', () => {
    expect(detectDialect(project({ dependencies: { '@neondatabase/serverless': '^0.10.4' } }))).toEqual({
      dialect: 'postgresql',
      reason: null,
    });
  });

  it('detects mysql from `mysql2`', () => {
    expect(detectDialect(project({ dependencies: { mysql2: '^3.11.3' } }))).toEqual({
      dialect: 'mysql',
      reason: null,
    });
  });

  it('detects sqlite from `better-sqlite3`', () => {
    expect(detectDialect(project({ dependencies: { 'better-sqlite3': '^11.0.0' } }))).toEqual({
      dialect: 'sqlite',
      reason: null,
    });
  });

  it('detects sqlite from a D1 `wrangler.toml` binding (no driver package)', () => {
    const dir = project({}, '[[d1_databases]]\nbinding = "DB"\ndatabase_name = "recall"\n');
    expect(detectDialect(dir)).toEqual({ dialect: 'sqlite', reason: null });
  });

  it('detects sqlite from a D1 binding in wrangler.jsonc (comments, trailing commas)', () => {
    const dir = project({ devDependencies: { '@cloudflare/workers-types': '^4.0.0' } });
    writeFileSync(path.join(dir, 'wrangler.jsonc'), [
      '{',
      '  // Worker config, as the generator writes it',
      '  "name": "w", "compatibility_date": "2026-01-01", /* url-like string: */ "route": "https://x.example/*",',
      '  "d1_databases": [{ "binding": "DB", "database_name": "db", "database_id": "x", },],',
      '}',
    ].join('\n'));
    expect(detectDialect(dir)).toEqual({ dialect: 'sqlite', reason: null });
  });

  it('detects sqlite from a D1 binding under an env section of wrangler.json', () => {
    const dir = project({});
    writeFileSync(path.join(dir, 'wrangler.json'), JSON.stringify({ name: 'w', env: { production: { d1_databases: [{ binding: 'DB' }] } } }));
    expect(detectDialect(dir)).toEqual({ dialect: 'sqlite', reason: null });
  });

  it('detects sqlite from an env-scoped `[[env.<name>.d1_databases]]` in wrangler.toml', () => {
    const dir = project({}, '[[env.production.d1_databases]]\nbinding = "DB"\n');
    expect(detectDialect(dir)).toEqual({ dialect: 'sqlite', reason: null });
  });

  it('names no dialect for a Wrangler config without a D1 binding', () => {
    const dir = project({ devDependencies: { '@cloudflare/workers-types': '^4.0.0' } });
    writeFileSync(path.join(dir, 'wrangler.jsonc'), '{\n  // KV only\n  "kv_namespaces": [{ "binding": "CACHE", "id": "k" }],\n}\n');
    expect(detectDialect(dir)).toEqual({ dialect: null, reason: NO_DRIVER_REASON });
  });

  it('reads devDependencies (e.g. `postgres` as a dev driver)', () => {
    expect(detectDialect(project({ devDependencies: { postgres: '^3.4.4' } }))).toEqual({
      dialect: 'postgresql',
      reason: null,
    });
  });

  it('returns undetermined (named reason) when no driver is declared', () => {
    const result = detectDialect(project({ dependencies: { react: '^19.0.0' } }));
    expect(result.dialect).toBeNull();
    expect(result.reason).toContain('dialect undetermined');
    expect(result.reason).toContain('no database driver');
  });

  it('returns undetermined (ambiguous reason) when two dialects are declared', () => {
    const result = detectDialect(project({ dependencies: { pg: '^8.16.3', mysql2: '^3.11.3' } }));
    expect(result.dialect).toBeNull();
    expect(result.reason).toContain('dialect undetermined');
    expect(result.reason).toContain('ambiguous');
    expect(result.reason).toContain('postgresql');
    expect(result.reason).toContain('mysql');
  });

  it('does not infer a dialect from a query builder or ORM (knex/drizzle/prisma)', () => {
    const result = detectDialect(project({ dependencies: { knex: '^3.0.0', 'drizzle-orm': '^0.39.0', '@prisma/client': '^5.0.0' } }));
    expect(result.dialect).toBeNull();
    expect(result.reason).toContain('dialect undetermined');
  });

  it('does not infer a dialect from a non-SQL store (mongodb)', () => {
    const result = detectDialect(project({ dependencies: { mongodb: '^6.0.0' } }));
    expect(result.dialect).toBeNull();
  });

  it('returns undetermined when there is no package.json at all', () => {
    expect(detectDialect(project({}))).toEqual({
      dialect: null,
      reason: NO_DRIVER_REASON,
    });
  });
});

/** A project whose Go module lives in `backend/`, with one `.go` file. */
function goProject(goMod: string): { root: string; files: string[] } {
  const root = mkdtempSync(path.join(tmpdir(), 'dialect-detect-go-'));
  tmpDirs.push(root);
  mkdirSync(path.join(root, 'backend', 'store'), { recursive: true });
  writeFileSync(path.join(root, 'backend', 'go.mod'), goMod);
  const file = path.join(root, 'backend', 'store', 'store.go');
  writeFileSync(file, 'package store\n');
  return { root, files: [file] };
}

describe('detectDialect — Go module drivers', () => {
  it('names postgresql from a nested module that requires pgx directly', () => {
    const { root, files } = goProject([
      'module example.com/app',
      '',
      'require (',
      '\tgithub.com/jackc/pgx/v5 v5.11.0 // a trailing note',
      '\tgithub.com/snowflakedb/gosnowflake/v2 v2.2.0',
      '\tgithub.com/go-sql-driver/mysql v1.9.0 // indirect',
      ')',
      '',
    ].join('\n'));
    expect(detectDialect(root, files)).toEqual({ dialect: 'postgresql', reason: null });
  });

  it('ignores a driver required only indirectly', () => {
    const { root, files } = goProject('module example.com/app\n\nrequire github.com/lib/pq v1.12.3 // indirect\n');
    expect(detectDialect(root, files)).toEqual({ dialect: null, reason: NO_DRIVER_REASON });
  });

  it('reads single-line and block requirements, minus indirect ones', () => {
    expect(goDirectRequirements([
      'module m',
      'require modernc.org/sqlite v1.30.0',
      'require (',
      '\tgithub.com/a/b v1.0.0',
      '\tgithub.com/c/d v1.0.0 // indirect',
      ')',
    ].join('\n'))).toEqual(['modernc.org/sqlite', 'github.com/a/b']);
  });
});
