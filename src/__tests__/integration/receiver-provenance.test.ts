/**
 * Which receivers the audit proves to be database handles, from their
 * declarations, end to end. Two signals, one project:
 * - loop-query: a call with no SQL text inside a loop is an N+1 round trip only
 *   when the receiver is PROVEN a handle (by an import from a database
 *   package's handle list, a constructor from one, or a declared ambient type);
 *   a receiver that is merely unproven raises nothing;
 * - unknown-table: a call given SQL text is judged unless the receiver is
 *   proven NOT a database (a non-database export of a database package, a Node
 *   builtin); SQL text alone makes an unproven receiver a handle.
 *
 * Decisions (each a file):
 * - a named import is a handle only when the package lists that name
 *   (D1Database from @cloudflare/workers-types yes, KVNamespace no; pg Pool
 *   yes, also renamed); a default or namespace import of a database package
 *   is its handle;
 * - an ambient `D1Database` annotation (or `D1Database | null`) is a handle
 *   only when @cloudflare/workers-types is a declared dependency;
 * - a type name resolves to its origin first: a local `interface D1Database`
 *   or an import from another package is not the manifest's type;
 * - `this.db = new Database()` proves the field; an assignment from an
 *   unbound factory does not, and neither does an unbound `getConnection()`;
 * - a non-handle export of a database package (`eq` from drizzle-orm) and a
 *   Node builtin (`cp.exec('SELECT …')` runs a shell) are proven not to be
 *   databases, even given SQL text; a runtime module the manifest lists
 *   (`node:sqlite`) is a database client.
 *
 * Replaces the spec69/spec70 provenance unit specs (manifest handle types,
 * binding forms, factory returns, disabled siblings).
 *
 * Integration suite — real runAudit() + WASM.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

/** A function that calls `call` (no SQL text) once per id. */
const loop = (header: string, params: string, call: string): string =>
  `${header}\n/** Fetches each id. */\nexport async function each(${params}ids: string[]) {\n  for (const id of ids) {\n    await ${call};\n  }\n}\n`;

/** A loop over a `db: D1Database` parameter, whose type `header` declares or imports (or nothing does). */
const d1Loop = (header: string): string => loop(header, 'db: D1Database, ', 'db.prepare(id).first()');

/** Files proving or not proving a handle WITHOUT SQL text: loop-query fires on the handles. */
const LOOP_FILES: Record<string, string> = {
  'src/d1Import.ts': d1Loop("import type { D1Database } from '@cloudflare/workers-types';"),
  'src/kvImport.ts': loop("import type { KVNamespace } from '@cloudflare/workers-types';", 'kv: KVNamespace, ', 'kv.get(id)'),
  'src/pgPool.ts': loop("import { Pool } from 'pg';\nconst pool = new Pool();", '', 'pool.query(id)'),
  'src/pgRenamed.ts': loop("import { Pool as PgPool } from 'pg';\nconst pool = new PgPool();", '', 'pool.query(id)'),
  'src/sqliteDefault.ts': loop("import Database from 'better-sqlite3';\nconst db = new Database('a.db');", '', 'db.prepare(id).get()'),
  'src/mysqlDefault.ts': loop("import mysql from 'mysql2/promise';", '', 'mysql.query(id)'),
  'src/pgNamespace.ts': loop("import * as pg from 'pg';", '', 'pg.query(id)'),
  'src/ambient.ts': d1Loop(''),
  'src/ambientUnion.ts': loop('', 'db: D1Database | null, ', 'db?.prepare(id).first()'),
  'src/localShadow.ts': d1Loop('/** A project-local type that happens to share the name. */\ninterface D1Database { prepare(q: string): { first(): unknown } }'),
  'src/otherPackage.ts': d1Loop("import type { D1Database } from 'my-own-d1';"),
  'src/fieldCtor.ts': "import Database from 'better-sqlite3';\n\n/** A store over SQLite. */\nexport class Store {\n  private db: any;\n  constructor() {\n    this.db = new Database('a.db');\n  }\n  /** Fetches each id. */\n  async each(ids: string[]) {\n    for (const id of ids) {\n      await this.db.prepare(id).get();\n    }\n  }\n}\n",
  'src/fieldUnbound.ts': "/** A store over something. */\nexport class Store {\n  private db: any;\n  constructor() {\n    this.db = makeThing();\n  }\n  /** Fetches each id. */\n  async each(ids: string[]) {\n    for (const id of ids) {\n      await this.db.prepare(id).get();\n    }\n  }\n}\n",
  'src/nodeSqlite.ts': loop("import { DatabaseSync } from 'node:sqlite';\nconst db = new DatabaseSync(':memory:');", '', 'db.prepare(id).get()'),
  'src/unboundFactory.ts': loop('const conn = getConnection();', '', 'conn.query(id)'),
};

/** Files given SQL text: unknown-table names the ghost table unless the receiver is proven not a database. */
const SQL_FILES: Record<string, string> = {
  'src/sqlUnbound.ts': "const conn = getConnection();\n/** Reads one note. */\nexport const read = () => conn.query('SELECT id FROM ghost_unbound');\n",
  'src/sqlDrizzleEq.ts': "import { eq } from 'drizzle-orm';\n/** Not a query: eq builds a predicate. */\nexport const pred = () => eq('SELECT id FROM ghost_eq', 1);\n",
  'src/sqlNodeSqlite.ts': "import { DatabaseSync } from 'node:sqlite';\nconst db = new DatabaseSync(':memory:');\n/** Reads one row. */\nexport const row = () => db.prepare('SELECT id FROM ghost_node_sqlite').get();\n",
  'src/sqlBuiltin.ts': "import * as cp from 'node:child_process';\n/** Runs a shell command whose text looks like SQL. */\nexport const text = () => cp.exec('SELECT id FROM ghost_fs');\n",
};

const PACKAGE = JSON.stringify({
  name: 'receivers', type: 'module',
  dependencies: { pg: '^8.11.0', 'better-sqlite3': '^11.0.0', mysql2: '^3.0.0', 'drizzle-orm': '^0.30.0' },
  devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
});

let dir: string;
let loopFiles: string[];

/** The SQL-text files, in a project with one database driver so the dialect (and unknown-table) is decided. */
let sqlDir: string;
let unknownTables: string[];

/** The ambient-annotation files, audited in a project that does not declare @cloudflare/workers-types. */
let undeclaredDir: string;
let undeclaredLoopFiles: string[];

/** Audit a project; the files loop-query fires in, and the tables unknown-table names. */
async function audit(root: string, files: Record<string, string>): Promise<{ loops: string[]; tables: string[] }> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), text);
  }
  const result = await runAudit({ projectRoot: root, indexFunctions: false, scope: 'all' });
  const violations = Object.values(result.analyzerResults ?? {}).flatMap((a) => a.violations ?? []);
  return {
    loops: [...new Set(violations.filter((v) => v.rule === 'loop-query').map((v) => v.file.slice(root.length + 1)))].sort(),
    tables: [...new Set(violations.filter((v) => v.rule === 'unknown-table').map((v) => (v.message.match(/'([^']+)'/) ?? [])[1]))].sort(),
  };
}

describe('which declarations prove a database handle', () => {
  beforeAll(async () => {
    initializeLanguages();
    await initParsers();
    dir = await realpath(await mkdtemp(join(tmpdir(), 'ca-receivers-')));
    loopFiles = (await audit(dir, { 'package.json': PACKAGE, ...LOOP_FILES })).loops;
    sqlDir = await realpath(await mkdtemp(join(tmpdir(), 'ca-receivers-sql-')));
    unknownTables = (await audit(sqlDir, {
      'package.json': JSON.stringify({ name: 'sql', type: 'module', dependencies: { 'better-sqlite3': '^11.0.0', 'drizzle-orm': '^0.30.0' } }),
      'migrations/001.sql': 'CREATE TABLE notes (id INTEGER PRIMARY KEY);\n',
      ...SQL_FILES,
    })).tables;
    undeclaredDir = await realpath(await mkdtemp(join(tmpdir(), 'ca-receivers-undeclared-')));
    undeclaredLoopFiles = (await audit(undeclaredDir, {
      'package.json': JSON.stringify({ name: 'bare', type: 'module', dependencies: { 'better-sqlite3': '^11.0.0' } }),
      'src/ambient.ts': LOOP_FILES['src/ambient.ts'],
      'src/ambientUnion.ts': LOOP_FILES['src/ambientUnion.ts'],
    })).loops;
  }, 180_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(undeclaredDir, { recursive: true, force: true });
    await rm(sqlDir, { recursive: true, force: true });
  });

  it('a listed named import, a renamed one, a default and a namespace import of a database package are handles', () => {
    expect(loopFiles).toEqual(expect.arrayContaining(['src/d1Import.ts', 'src/pgPool.ts', 'src/pgRenamed.ts', 'src/sqliteDefault.ts', 'src/mysqlDefault.ts', 'src/pgNamespace.ts']));
  });

  it('an unlisted export of a database package (KVNamespace) is no handle', () => {
    expect(loopFiles).not.toContain('src/kvImport.ts');
  });

  it('an ambient D1Database annotation is a handle only with @cloudflare/workers-types declared', () => {
    expect(loopFiles).toEqual(expect.arrayContaining(['src/ambient.ts', 'src/ambientUnion.ts']));
    expect(undeclaredLoopFiles).toEqual([]);
  });

  it('a type name resolves to its origin first: a local interface or another package is not the manifest type', () => {
    expect(loopFiles).not.toContain('src/localShadow.ts');
    expect(loopFiles).not.toContain('src/otherPackage.ts');
  });

  it('a field assigned from a database constructor is a handle; one from an unbound factory is not, nor an unbound getConnection()', () => {
    expect(loopFiles).toContain('src/fieldCtor.ts');
    expect(loopFiles).not.toContain('src/fieldUnbound.ts');
    expect(loopFiles).not.toContain('src/unboundFactory.ts');
  });

  it('names exactly the proven handles', () => {
    expect(loopFiles).toEqual(['src/ambient.ts', 'src/ambientUnion.ts', 'src/d1Import.ts', 'src/fieldCtor.ts', 'src/mysqlDefault.ts',
      'src/nodeSqlite.ts', 'src/pgNamespace.ts', 'src/pgPool.ts', 'src/pgRenamed.ts', 'src/sqliteDefault.ts']);
  });

  it('a runtime module the manifest lists (node:sqlite) is a database client', () => {
    expect(loopFiles).toContain('src/nodeSqlite.ts');
    expect(unknownTables).toContain('ghost_node_sqlite');
  });

  it('SQL text makes an unproven receiver a handle, but not a proven non-database (drizzle eq, a Node builtin)', () => {
    expect(unknownTables).toEqual(['ghost_node_sqlite', 'ghost_unbound']);
  });
});
