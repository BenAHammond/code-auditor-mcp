/**
 * Schema-rule regression cases: when the table catalog is trustworthy enough
 * to call a reference unknown, and when it is not.
 */
import type { CaseSamples } from './types.js';

/** The Prisma client module every Prisma case imports. */
const PRISMA_CLIENT = "import { PrismaClient } from '@prisma/client';\n\nconst prisma = new PrismaClient();\nexport default prisma;\n";

/** A Prisma schema declaring `model User`, optionally mapped to another table name. */
const prismaSchema = (map?: string): string =>
  `datasource db {\n  provider = "sqlite"\n  url      = "file:./db.sqlite"\n}\n\nmodel User {\n  id    Int    @id @default(autoincrement())\n  email String @unique\n${map ? `\n  @@map("${map}")\n` : ''}}\n`;

/** The migration Prisma generates for the model, creating `table`. */
const prismaMigration = (table: string): string =>
  `CREATE TABLE "${table}" (\n  "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,\n  "email" TEXT NOT NULL\n);\n`;

/** A file finding a user through the Prisma client's `accessor`. */
const prismaQuery = (accessor: string): string => `import prisma from './db/index';

/** Finds a user by email. */
export async function findUser(email: string) {
  return prisma.${accessor}.findFirst({ where: { email } });
}
`;

/** A Prisma project: client, schema (optionally @@map-ped) and the migration creating `table`. */
const prismaFiles = (table: string, map?: string): Record<string, string> => ({
  'db/index.ts': PRISMA_CLIENT,
  'db/schema.prisma': prismaSchema(map),
  'db/migrations/1_init/migration.sql': prismaMigration(table),
});

/** The packages a Prisma-on-SQLite project declares. */
const PRISMA_DEPENDENCIES = { '@prisma/client': '6.1.0', 'better-sqlite3': '^11.0.0' };

/** An ETL transform creating its output under a templated, versioned name, beside a migration. */
const VERSIONED_FILES = {
  'migrations/001_users.sql': 'CREATE TABLE users (id integer PRIMARY KEY, email text);\n',
  'etl/transform.sql': 'CREATE TABLE IF NOT EXISTS individual_samples_{{VERSION}} (id integer, tag text);\n',
};

/** A pg query file reading `table`. */
const pgSelect = (table: string): string => `import { Pool } from 'pg';

const pool = new Pool();

/** Reads every sample id. */
export async function sampleIds() {
  return pool.query('SELECT id FROM ${table}');
}
`;

/** A PostgreSQL migration creating the lower-case `pdp_results`. */
const PG_RESULTS_FILES = { 'migrations/001_results.sql': 'CREATE TABLE pdp_results (id integer PRIMARY KEY, commodity text);\n' };

/** A migration declaring the reference table and the cache; nothing in it writes rows. */
const LIFECYCLE_MIGRATION = {
  'migrations/001_init.sql':
    'CREATE TABLE means_ref (id integer PRIMARY KEY, commodity text, mean numeric);\n' +
    'CREATE TABLE results (id integer PRIMARY KEY, commodity text, x numeric);\n' +
    'CREATE TABLE totals_cache (id integer PRIMARY KEY, commodity text, n integer);\n',
};

/** The read-never-written message naming means_ref. */
const MEANS_REF_READ = "Table 'means_ref' is read";

/** A go.mod requiring the lib/pq Postgres driver. */
const GO_MOD_PQ = 'module example.com/app\n\ngo 1.22\n\nrequire github.com/lib/pq v1.10.9\n';

/** The lifecycle migration with a go.mod requiring a Postgres driver. */
const GO_LIFECYCLE_FILES = { ...LIFECYCLE_MIGRATION, 'go.mod': GO_MOD_PQ };

/** A Go file running each statement through database/sql. */
const goMeansRead = (...statements: string[]): string =>
  `package means\n\nimport "database/sql"\n\n// Load runs the statements.\nfunc Load(db *sql.DB) {\n${statements.map((q) => `\t_, _ = db.Query("${q}", 1)\n`).join('')}}\n`;


/** A generic job writer that names its table through a variable, and the
 *  registry of tables it fills. */
const TEMPLATED_WRITER = {
  'pipeline.ts': `import { Pool } from 'pg';

const pool = new Pool();

/** Queues a job in its kind's table. */
export async function enqueue(table: string, id: number) {
  await pool.query(\`INSERT INTO \${table} (id) VALUES ($1)\`, [id]);
}
`,
  'registry.ts': `/** The job kinds and the tables they queue in. */
export const KINDS = [{ kind: 'sync', table: 'jobs' }];
`,
  'migrations/002_jobs.sql': 'CREATE TABLE jobs (id integer PRIMARY KEY);\nCREATE TABLE votes (id integer PRIMARY KEY, v integer);\n',
};

/** A loader that holds each table's INSERT text in a spec table and sends it
 *  through a statement it builds from that text. */
const HELD_WRITER = {
  'loader.ts': `import { Pool } from 'pg';

const pool = new Pool();

/** Each reference table's insert statement. */
const REF_TABLES = [{ insert: 'INSERT INTO commodity_ref (id, name) VALUES ($1, $2)' }];

/** Loads one row into every reference table. */
export async function loadRefs(row: unknown[]) {
  for (const ref of REF_TABLES) {
    const base = ref.insert.replace(/ VALUES .*$/, '');
    await pool.query(\`\${base} VALUES ($1, $2)\`, row);
  }
}
`,
  'migrations/003_refs.sql': 'CREATE TABLE commodity_ref (id integer PRIMARY KEY, name text);\n',
};

/** A loader holding `statement` as text (the only write to `orders`) and sending a statement built from it. */
const heldOrdersWriter = (statement: string): Record<string, string> => ({
  'loader.ts': `import { Pool } from 'pg';

const pool = new Pool();

/** The order table's write statement. */
const ORDERS = { write: '${statement}' };

/** Writes one order row. */
export async function saveOrder(row: unknown[]) {
  const base = ORDERS.write.trim();
  await pool.query(\`\${base}\`, row);
}
`,
  'migrations/004_orders.sql': 'CREATE TABLE orders (id integer PRIMARY KEY, total numeric);\n',
});

/** A script loading the reference table with a top-level INSERT. */
const LOAD_SCRIPT =
  'INSERT INTO means_ref (id, commodity, mean)\n  SELECT min(id), commodity, avg(x) FROM results GROUP BY commodity;\n';

/** A script filling a temp table inside a DO block and renaming it into place. */
const SWAP_SCRIPT = `CREATE TABLE totals_cache_temp (id integer PRIMARY KEY, commodity text, n integer);
DO $$
BEGIN
  INSERT INTO totals_cache_temp (id, commodity, n) SELECT min(id), commodity, count(*) FROM results GROUP BY commodity;
  DROP TABLE IF EXISTS totals_cache CASCADE;
  ALTER TABLE totals_cache_temp RENAME TO totals_cache;
END $$;
`;

/** A PostgreSQL migration whose table has columns named by non-reserved keywords. */
const KEYWORD_COLUMN_FILES = { 'migrations/001_gizmo.sql': 'CREATE TABLE gizmo_log (org_id uuid NOT NULL, gizmo_id uuid, at timestamptz NOT NULL, local text);\n' };

/** A pg query file running `sql`. */
const pgRun = (sql: string): string => `import { Pool } from 'pg';

const pool = new Pool();

/** Runs the query for one org. */
export async function run(orgId: string) {
  return pool.query('${sql}', [orgId]);
}
`;

/** A Go file whose query is held in `q`, set to `first` and, on one path, to
 *  `second`: every value a whole literal, so each is a statement it may run. */
const goHeldQuery = (first: string, second: string): Pick<CaseSamples[string]['valid'][number], 'code' | 'files'> => ({
  code: `package store\n\nimport "database/sql"\n\n// Results reads the results, only those with a commodity when asked.\nfunc Results(db *sql.DB, priced bool) (*sql.Rows, error) {\n\tq := "${first}"\n\tif priced {\n\t\tq = "${second}"\n\t}\n\treturn db.Query(q)\n}\n`,
  files: { ...PG_RESULTS_FILES, 'go.mod': GO_MOD_PQ },
});

/** A statement naming the misspelled results table. */
const DELETE_PDP_RESULTZ = 'DELETE FROM pdp_resultz';

/** The finding naming the misspelled results table. */
const PDP_RESULTZ_UNKNOWN = "unknown table 'pdp_resultz'";

/** A Go wrapper sending its own parameter to the database as SQL. */
const GO_RUN_WRAPPER = 'package store\n\nimport "database/sql"\n\n// run executes one statement.\nfunc run(db *sql.DB, q string) error {\n\t_, err := db.Exec(q)\n\treturn err\n}\n';

/** A Go caller of `run` passing `sql` as the statement. */
const goRunCaller = (sql: string): string => `package store\n\nimport "database/sql"\n\n// Purge clears the results.\nfunc Purge(db *sql.DB) error {\n\treturn run(db, "${sql}")\n}\n`;

/** A go.mod requiring lib/pq beside the results migration. */
const GO_PQ_FILES = { ...PG_RESULTS_FILES, 'go.mod': GO_MOD_PQ };

/** A Go store whose `run` method forwards its parameter to its handle as SQL,
 *  and whose `Purge` calls it through the receiver with `sql`; `other` is a
 *  different type with a `run` method of its own. */
const goMethodWrapper = (sql: string, otherSql: string): string => `package store

import "database/sql"

// Store holds the handle.
type Store struct{ db *sql.DB }

// Other is no store.
type Other struct{}

// run executes one statement.
func (s *Store) run(q string) error {
\t_, err := s.db.Exec(q)
\treturn err
}

// run records a label.
func (o *Other) run(label string) error { return nil }

// Purge clears the results.
func (s *Store) Purge(o *Other) error {
\tif err := o.run("${otherSql}"); err != nil {
\t\treturn err
\t}
\treturn s.run("${sql}")
}
`;

/** A Go file reading `table` through database/sql, beside a migration and a go.mod requiring `require`. */
const goToolProject = (table: string, require: string): Pick<CaseSamples[string]['valid'][number], 'code' | 'files'> => ({
  code: `package store\n\nimport "database/sql"\n\n// Versions lists the applied migration versions.\nfunc Versions(db *sql.DB) (*sql.Rows, error) {\n\treturn db.Query("SELECT version FROM ${table}")\n}\n`,
  files: { ...PG_RESULTS_FILES, 'go.mod': `module example.com/app\n\ngo 1.22\n\nrequire (\n\t${require}\n\tgithub.com/lib/pq v1.10.9\n)\n` },
});

/** unknown-table and table-naming-convention cases: when the catalog is trusted to call a reference unknown, and which names a reference is judged by. */
export const SCHEMA_CASES: CaseSamples = {
  'unknown-table': {
    valid: [
      {
        name: 'Go: a query held in a variable set to a whole literal on each path is read as each: both name a declared table',
        path: 'results.go', ownProject: true, dependencies: {},
        ...goHeldQuery('SELECT id FROM pdp_results', 'SELECT id FROM pdp_results WHERE commodity IS NOT NULL'),
      },
      {
        name: 'a CREATE with a templated name declares each versioned table it creates',
        path: 'samples.ts',
        code: pgSelect('individual_samples_2025_2'),
        files: VERSIONED_FILES,
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
      {
        name: 'a catalog of tool tables alone (prisma → _prisma_migrations) is no catalog: the guard stays open',
        path: 'signin.ts',
        code: `import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

/** Finds a user by email. */
export async function findUser(email: string) {
  return prisma.user.findFirst({ where: { email } });
}
`,
        ownProject: true,
        dependencies: { '@prisma/client': '6.1.0', prisma: '6.1.0' },
      },
      {
        name: 'a Prisma accessor resolves through its model to the table the migration creates',
        path: 'signin.ts',
        code: prismaQuery('user'),
        files: prismaFiles('User'),
        ownProject: true,
        dependencies: PRISMA_DEPENDENCIES,
      },
      {
        name: "a Prisma model's @@map names its table",
        path: 'signin.ts',
        code: prismaQuery('user'),
        files: prismaFiles('users', 'users'),
        ownProject: true,
        dependencies: PRISMA_DEPENDENCIES,
      },
      {
        name: 'a column named by a non-reserved keyword (at, local) still parses, and its table resolves',
        path: 'gizmo.ts', code: pgRun('SELECT gizmo_id, at, local FROM gizmo_log WHERE org_id = $1'), files: KEYWORD_COLUMN_FILES, ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
      {
        name: 'knex owns knex_migrations: a project depending on knex may read it',
        path: 'versions.ts', code: pgSelect('knex_migrations'), files: PG_RESULTS_FILES, ownProject: true,
        dependencies: { pg: '^8.11.0', knex: '^3.1.0' },
      },
      {
        name: 'golang-migrate, required directly, owns schema_migrations',
        path: 'versions.go', ownProject: true, dependencies: {}, ...goToolProject('schema_migrations', 'github.com/golang-migrate/migrate/v4 v4.19.1'),
      },
      {
        name: 'PostgreSQL folds an unquoted name: FROM PDP_Results reads pdp_results',
        path: 'results.ts',
        code: pgSelect('PDP_Results'),
        files: PG_RESULTS_FILES,
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
    ],
    invalid: [
      {
        name: 'Go: a method forwarding its parameter is read at a caller through its receiver',
        path: 'store.go', ownProject: true, dependencies: {},
        code: goMethodWrapper(DELETE_PDP_RESULTZ, 'audit'),
        files: GO_PQ_FILES,
        count: 1, mentions: [PDP_RESULTZ_UNKNOWN],
      },
      {
        name: 'Go: a wrapper forwarding its parameter to db.Exec is read at its caller: the caller names an unknown table',
        path: 'results.go', ownProject: true, dependencies: {},
        code: GO_RUN_WRAPPER + goRunCaller(DELETE_PDP_RESULTZ).replace('package store\n\nimport "database/sql"\n', ''),
        files: GO_PQ_FILES,
        count: 1, mentions: [PDP_RESULTZ_UNKNOWN],
      },
      {
        name: 'Go: a wrapper is read at a caller in a sibling file of its package',
        path: 'purge.go', ownProject: true, dependencies: {},
        code: goRunCaller(DELETE_PDP_RESULTZ),
        files: { ...GO_PQ_FILES, 'run.go': GO_RUN_WRAPPER },
        count: 1, mentions: [PDP_RESULTZ_UNKNOWN],
      },
      {
        name: 'Go: a statement concatenating a constant declared in a sibling file of the package is read: it names an unknown table',
        path: 'results.go', ownProject: true, dependencies: {},
        code: 'package store\n\nimport "database/sql"\n\n// Clear removes the results.\nfunc Clear(db *sql.DB) error {\n\t_, err := db.Exec("DELETE FROM " + resultsTable + " WHERE id = $1", 1)\n\treturn err\n}\n',
        files: { ...GO_PQ_FILES, 'tables.go': 'package store\n\nconst resultsTable = "pdp_resultz"\n' },
        count: 1, mentions: [PDP_RESULTZ_UNKNOWN],
      },
      {
        name: 'Go: a query held in a variable set to a whole literal on each path is read as each: the second path names an unknown table',
        path: 'results.go', ownProject: true, dependencies: {},
        ...goHeldQuery('SELECT id FROM pdp_results', 'SELECT id FROM pdp_resultz WHERE commodity IS NOT NULL'),
        count: 1, mentions: [PDP_RESULTZ_UNKNOWN],
      },
      {
        name: 'a keyword column does not hide an unknown table: the statement parses and gizmo_logs is judged',
        path: 'gizmo.ts', code: pgRun('UPDATE gizmo_logs SET at = now() WHERE org_id = $1'), files: KEYWORD_COLUMN_FILES, ownProject: true,
        dependencies: { pg: '^8.11.0' }, count: 1, mentions: ["unknown table 'gizmo_logs'"],
      },
      {
        name: 'an escaped quote inside a quoted SQL string is read as a quote: the statement parses and gizmo_logz is judged',
        path: 'gizmo.ts', code: pgRun("SELECT id FROM gizmo_logz WHERE local = \\'x\\' AND org_id = $1"), files: KEYWORD_COLUMN_FILES, ownProject: true,
        dependencies: { pg: '^8.11.0' }, count: 1, mentions: ["unknown table 'gizmo_logz'"],
      },
      {
        name: 'a double-quoted SQL string holding a single quote is read as written',
        path: 'gizmo.ts', code: pgRun('SELECT id FROM gizmo_logy WHERE org_id = $1').replace("'SELECT id FROM gizmo_logy WHERE org_id = $1'", `"SELECT id FROM gizmo_logy WHERE local = 'x' AND org_id = $1"`),
        files: KEYWORD_COLUMN_FILES, ownProject: true, dependencies: { pg: '^8.11.0' }, count: 1, mentions: ["unknown table 'gizmo_logy'"],
      },
      {
        name: 'a parenthesized SQL literal is the literal: its table is judged',
        path: 'gizmo.ts', code: pgRun('SELECT id FROM gizmo_logq WHERE org_id = $1').replace("'SELECT id FROM gizmo_logq WHERE org_id = $1'", "('SELECT id FROM gizmo_logq WHERE org_id = $1')"),
        files: KEYWORD_COLUMN_FILES, ownProject: true, dependencies: { pg: '^8.11.0' }, count: 1, mentions: ["unknown table 'gizmo_logq'"],
      },
      {
        // A generated query: the reader flattens the chain without recursion
        // (and without re-reading each prefix), so its table is still judged.
        name: 'a 20,000-term SQL concatenation is read whole: its table is judged',
        path: 'gizmo.ts',
        code: pgRun('SELECT id FROM gizmo_logw WHERE org_id = $1').replace("'SELECT id FROM gizmo_logw WHERE org_id = $1'",
          `'SELECT id' + ${Array.from({ length: 20_000 }, () => "' '").join(' + ')} + ' FROM gizmo_logw WHERE org_id = $1'`),
        files: KEYWORD_COLUMN_FILES, ownProject: true, dependencies: { pg: '^8.11.0' }, count: 1, mentions: ["unknown table 'gizmo_logw'"],
      },
      {
        name: 'Go: a 20,000-term SQL concatenation is read whole: its table is judged',
        path: 'versions.go', ownProject: true, dependencies: {},
        ...(({ code, files }) => ({
          files,
          code: code.replace('"SELECT version FROM goose_db_version"', `"SELECT version" + ${Array.from({ length: 20_000 }, () => '" "').join(' + ')} + " FROM goose_db_version"`),
        }))(goToolProject('goose_db_version', 'github.com/pressly/goose/v3 v3.1.0 // indirect')),
        count: 1, mentions: ["unknown table 'goose_db_version'"],
      },
      {
        name: 'without knex, knex_migrations is an unknown table',
        path: 'versions.ts', code: pgSelect('knex_migrations'), files: PG_RESULTS_FILES, ownProject: true,
        dependencies: { pg: '^8.11.0' }, count: 1, mentions: ["unknown table 'knex_migrations'"],
      },
      {
        name: 'a migration tool required only indirectly owns no table in this project',
        path: 'versions.go', ownProject: true, dependencies: {}, ...goToolProject('goose_db_version', 'github.com/pressly/goose/v3 v3.1.0 // indirect'),
        count: 1, mentions: ["unknown table 'goose_db_version'"],
      },
      {
        name: 'a quoted name keeps its case in PostgreSQL: "PDP_Results" is not pdp_results',
        path: 'results.ts',
        code: pgSelect('"PDP_Results"'),
        files: PG_RESULTS_FILES,
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        count: 1,
        mentions: ["unknown table 'PDP_Results'"],
      },
      {
        name: 'a templated CREATE declares only names sharing its prefix',
        path: 'samples.ts',
        code: pgSelect('samples_archive'),
        files: VERSIONED_FILES,
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        count: 1,
        mentions: ["unknown table 'samples_archive'"],
      },
      {
        name: 'a Prisma accessor naming no model is unknown, and the model table is suggested',
        path: 'signin.ts',
        code: prismaQuery('usr'),
        files: prismaFiles('User'),
        ownProject: true,
        dependencies: PRISMA_DEPENDENCIES,
        count: 1,
        mentions: ["unknown table 'usr'", "'User'"],
      },
    ],
  },
  'table-naming-convention': {
    valid: [
      {
        name: 'a Prisma call names its model through the accessor; the PascalCase table is the schema\'s to name',
        path: 'signin.ts',
        code: prismaQuery('user'),
        files: prismaFiles('User'),
        ownProject: true,
        dependencies: PRISMA_DEPENDENCIES,
      },
      {
        name: 'PostgreSQL folds an unquoted name: FROM PDP_Results names the snake_case table pdp_results',
        path: 'results.ts',
        code: pgSelect('PDP_Results'),
        files: PG_RESULTS_FILES,
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
    ],
    invalid: [
      {
        name: 'a quoted mixed-case name is the table name PostgreSQL keeps',
        path: 'results.ts',
        code: pgSelect('"CommodityServe"'),
        files: PG_RESULTS_FILES,
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        count: 1,
        mentions: ["Table name 'CommodityServe'"],
      },
    ],
  },
  'cross-domain/written-never-read': {
    valid: [
      {
        name: 'INSERT text a loader only holds is not a sent write: nothing is reported for its table',
        path: 'loader.ts',
        code: HELD_WRITER['loader.ts'],
        files: { 'migrations/003_refs.sql': HELD_WRITER['migrations/003_refs.sql'] },
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
    ],
    invalid: [
      {
        name: "a Go data-modifying CTE feeding an INSERT writes both its UPDATE target and its INSERT target",
        path: 'means.go', ownProject: true, dependencies: {},
        code: goMeansRead("WITH up AS (UPDATE results SET x = 1 WHERE id = $1 RETURNING id) INSERT INTO totals_cache (id) SELECT id FROM up"),
        files: GO_LIFECYCLE_FILES,
        count: 2,
        mentions: ["Table 'results' is written (update)", "Table 'totals_cache' is written (insert)"],
      },
    ],
  },
  'cross-domain/read-never-written': {
    valid: [
      {
        name: 'a MySQL delete naming its target by alias (DELETE m FROM means_ref m JOIN …) writes the aliased table',
        path: 'means.ts',
        code: "import mysql from 'mysql2/promise';\n\nconst pool = mysql.createPool({});\n\n/** Reads the means. */\nexport async function load(): Promise<unknown> {\n  return pool.query('SELECT id FROM means_ref');\n}\n\n/** Clears means a result no longer backs. */\nexport async function prune(): Promise<unknown> {\n  return pool.query('DELETE m FROM means_ref m JOIN totals_cache t ON t.commodity = m.commodity');\n}\n",
        files: { ...LIFECYCLE_MIGRATION, 'loader.ts': "import mysql from 'mysql2/promise';\n\nconst pool = mysql.createPool({});\n\n/** Fills the cache. */\nexport async function fill(): Promise<unknown> {\n  return pool.query('INSERT INTO totals_cache (id) VALUES (1)');\n}\n" },
        ownProject: true,
        dependencies: { mysql2: '^3.9.0' },
      },
      {
        name: 'a table whose INSERT text a loader holds and sends through a statement it builds is written',
        path: 'worker.ts',
        code: pgSelect('commodity_ref'),
        files: HELD_WRITER,
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
      {
        name: 'a table whose held MERGE INTO statement is its only write is written',
        path: 'orders.ts',
        code: pgSelect('orders'),
        files: heldOrdersWriter('MERGE INTO orders USING staged s ON orders.id = s.id WHEN MATCHED THEN UPDATE SET total = s.total'),
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
      {
        name: 'a table whose held UPSERT INTO statement is its only write is written',
        path: 'orders.ts',
        code: pgSelect('orders'),
        files: heldOrdersWriter('UPSERT INTO orders (id, total) VALUES ($1, $2)'),
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
      {
        name: "a SQL script's top-level INSERT writes the table code reads",
        path: 'means.ts',
        code: pgSelect('means_ref'),
        files: { ...LIFECYCLE_MIGRATION, 'scripts/load.sql': LOAD_SCRIPT },
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
      {
        name: 'a script that fills a temp table and renames it into place writes the renamed table',
        path: 'totals.ts',
        code: pgSelect('totals_cache'),
        files: { ...LIFECYCLE_MIGRATION, 'scripts/swap.sql': SWAP_SCRIPT },
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
      {
        name: 'a table a templated writer may fill (its name is a string in the code beside `INSERT INTO ${table}`) is not called never written',
        path: 'worker.ts',
        code: pgSelect('jobs'),
        files: { ...LIFECYCLE_MIGRATION, ...TEMPLATED_WRITER },
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
      {
        name: 'a table read only through a schema no DDL creates is in a warehouse: its writers are not observable here',
        path: 'warehouse.ts',
        code: pgSelect('warehouse.daily_rollup'),
        files: LIFECYCLE_MIGRATION,
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
    ],
    invalid: [
      {
        name: 'the same read unqualified is a table of the described catalog that nothing writes',
        path: 'warehouse.ts',
        code: pgSelect('daily_rollup'),
        files: LIFECYCLE_MIGRATION,
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        count: 1,
        mentions: ["Table 'daily_rollup' is read"],
      },
      {
        name: 'a Go read locking its rows (FOR UPDATE OF … SKIP LOCKED) is a read of a table nothing writes',
        path: 'means.go', ownProject: true, dependencies: {},
        code: goMeansRead('SELECT id FROM means_ref WHERE id = $1 FOR UPDATE OF means_ref SKIP LOCKED'),
        files: GO_LIFECYCLE_FILES,
        count: 1,
        mentions: [MEANS_REF_READ],
      },
      {
        name: 'a Go read comparing null-safely (IS NOT DISTINCT FROM) is a read of a table nothing writes',
        path: 'means.go', ownProject: true, dependencies: {},
        code: goMeansRead('SELECT id, commodity IS NOT DISTINCT FROM $1 AS same FROM means_ref'),
        files: GO_LIFECYCLE_FILES,
        count: 1,
        mentions: [MEANS_REF_READ],
      },
      {
        name: 'a Go existence check with an empty select list (EXISTS (SELECT FROM …)) is a read of a table nothing writes',
        path: 'means.go', ownProject: true, dependencies: {},
        code: goMeansRead('SELECT EXISTS (SELECT FROM means_ref WHERE id = $1)'),
        files: GO_LIFECYCLE_FILES,
        count: 1,
        mentions: [MEANS_REF_READ],
      },
      {
        name: "a Go read converting a time zone (AT TIME ZONE) is a read of a table nothing writes",
        path: 'means.go', ownProject: true, dependencies: {},
        code: goMeansRead("SELECT id FROM means_ref WHERE (clock_timestamp() AT TIME ZONE 'UTC') > $1"),
        files: GO_LIFECYCLE_FILES,
        count: 1,
        mentions: [MEANS_REF_READ],
      },
      {
        name: "a Go read through a MATERIALIZED CTE is a read of the CTE's table, never of the CTE",
        path: 'means.go', ownProject: true, dependencies: {},
        code: goMeansRead("WITH m AS MATERIALIZED (SELECT id FROM means_ref) SELECT id FROM m"),
        files: GO_LIFECYCLE_FILES,
        count: 1,
        mentions: [MEANS_REF_READ],
      },
      {
        name: "a Go read joining a CTE over a VALUES list is a read of the joined table, never of the CTE",
        path: 'means.go', ownProject: true, dependencies: {},
        code: goMeansRead("WITH e(c) AS (VALUES ('a'), ('b')) SELECT id FROM means_ref JOIN e ON e.c = means_ref.commodity"),
        files: GO_LIFECYCLE_FILES,
        count: 1,
        mentions: [MEANS_REF_READ],
      },
      {
        name: "a Go DELETE … USING reads its USING table and writes its target, which another query reads",
        path: 'means.go', ownProject: true, dependencies: {},
        code: goMeansRead('SELECT id FROM totals_cache', "DELETE FROM totals_cache t USING means_ref m WHERE t.commodity = m.commodity"),
        files: GO_LIFECYCLE_FILES,
        count: 1,
        mentions: [MEANS_REF_READ],
      },
      {
        name: 'a table only declared, never written, is read',
        path: 'means.ts',
        code: pgSelect('means_ref'),
        files: LIFECYCLE_MIGRATION,
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        count: 1,
        mentions: [MEANS_REF_READ],
      },
      {
        name: 'without a templated writer, a table named in a registry string is still never written',
        path: 'worker.ts',
        code: pgSelect('jobs'),
        files: {
          ...LIFECYCLE_MIGRATION, ...TEMPLATED_WRITER,
          'pipeline.ts': TEMPLATED_WRITER['pipeline.ts'].replace('INSERT INTO \${table}', 'INSERT INTO votes'),
        },
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        count: 1,
        mentions: ["Table 'jobs' is read"],
      },
      {
        name: 'beside a held INSERT for another table, a table nothing writes is still never written',
        path: 'worker.ts',
        code: pgSelect('ref_audit'),
        files: { ...HELD_WRITER, 'migrations/004_audit.sql': 'CREATE TABLE ref_audit (id integer PRIMARY KEY);\n' },
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        count: 1,
        mentions: ["Table 'ref_audit' is read"],
      },
      {
        name: 'beside the templated writer, a table whose name appears only in its own SELECT is still never written',
        path: 'votes.ts',
        code: pgSelect('votes').replace('SELECT id', 'SELECT v'),
        files: { ...LIFECYCLE_MIGRATION, ...TEMPLATED_WRITER },
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        count: 1,
        mentions: ["Table 'votes' is read"],
      },
    ],
  },
};
