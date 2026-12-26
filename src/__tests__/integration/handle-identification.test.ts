/**
 * Which receivers the audit treats as database handles, shown through
 * unknown-table: each receiver runs SQL against a table of its own that no
 * migration declares, so unknown-table names that table exactly when the
 * receiver was judged a handle.
 *
 * - a receiver declared from a database package is a handle;
 * - a receiver the declaration cannot decide (an untyped parameter) is a
 *   handle when its argument is SQL;
 * - a receiver typed by a local interface is only inferred not to be a
 *   database, so a SQL argument still makes it a handle;
 * - a receiver bound to a declared non-database package (vitest) is proven
 *   not to be one, and that proof outweighs a SQL argument;
 * - a receiver with neither a declaration nor a SQL argument is no handle;
 * - a transaction marker proves a handle only in SQL case: `s.on('end', f)`
 *   subscribes to a stream event. That one names no table, so loop-query shows
 *   it: a handle's call inside a loop is an N+1 round trip.
 *
 * Integration suite — real runAudit() + WASM.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'handles', dependencies: { 'better-sqlite3': '^11.0.0' }, devDependencies: { vitest: '^2.0.0' } }),
  'migrations/001.sql': 'CREATE TABLE notes (id INTEGER PRIMARY KEY);\n',
  'src/declared.ts': [
    "import Database from 'better-sqlite3';",
    '',
    "const db = new Database('a.db');",
    '/** Reads through a database client. */',
    "export const declared = (): unknown => db.prepare('SELECT id FROM ghost_declared').all();",
    '',
  ].join('\n'),
  'src/untyped.js': [
    '/** Reads through whatever it is handed. */',
    "export const untyped = (conn) => conn.query('SELECT id FROM ghost_untyped');",
    '',
  ].join('\n'),
  'src/local.ts': [
    '/** A runner this project defines. */',
    'interface Runner { query(sql: string): unknown }',
    '/** Reads through a locally typed runner. */',
    "export const local = (r: Runner): unknown => r.query('SELECT id FROM ghost_local');",
    '',
  ].join('\n'),
  'src/vitestText.js': [
    "import vitest from 'vitest';",
    '',
    '/** Hands SQL text to the test framework. */',
    "export const text = () => vitest.query('SELECT id FROM ghost_vitest');",
    '',
  ].join('\n'),
  'src/loop.js': [
    '/** Subscribes to each stream\'s end. */',
    'export function lower(streams, f) {',
    '  for (const s of streams) {',
    "    s.on('end', f);",
    '  }',
    '}',
    '',
    '/** Ends each connection\'s transaction. */',
    'export function upper(conns) {',
    '  for (const c of conns) {',
    "    c.exec('END');",
    '  }',
    '}',
    '',
  ].join('\n'),
  'src/cache.js': [
    '/** Reads a cache entry. */',
    "export const cached = (cache) => cache.get('ghost_cache');",
    '',
  ].join('\n'),
};

let dir: string;
let unknownTables: string[];
let loopQueryLines: number[];

describe('which receivers are database handles', () => {
  beforeAll(async () => {
    initializeLanguages();
    await initParsers();
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ca-handles-')));
    for (const [rel, text] of Object.entries(FILES)) {
      await mkdir(join(dir, rel, '..'), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    unknownTables = [...new Set(Object.values(result.analyzerResults ?? {})
      .flatMap((a) => a.violations ?? [])
      .filter((v) => v.rule === 'unknown-table')
      .map((v) => (v.message.match(/'([^']+)'/) ?? [])[1]))].sort();
    loopQueryLines = Object.values(result.analyzerResults ?? {})
      .flatMap((a) => a.violations ?? [])
      .filter((v) => v.rule === 'loop-query' && v.file.endsWith('loop.js'))
      .map((v) => v.line)
      .sort((a, b) => a - b);
  }, 180_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('a database-package receiver, an untyped receiver given SQL, and a locally typed receiver given SQL are handles', () => {
    expect(unknownTables).toEqual(expect.arrayContaining(['ghost_declared', 'ghost_untyped', 'ghost_local']));
  });

  it('a receiver proven to be a non-database package is no handle, even given SQL; nor is one with no evidence', () => {
    expect(unknownTables).not.toContain('ghost_vitest');
    expect(unknownTables).not.toContain('ghost_cache');
  });

  it('a transaction marker in SQL case proves a handle; a lowercase event name does not', () => {
    expect(loopQueryLines).toEqual([11]);
  });

  it('names exactly the handles\' tables', () => {
    expect(unknownTables).toEqual(['ghost_declared', 'ghost_local', 'ghost_untyped']);
  });
});
