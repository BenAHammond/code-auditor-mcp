/**
 * missing-org-filter regression cases: where a tenant predicate the query text
 * does not spell out is still found, and where its absence still fires.
 */
import type { CaseSamples } from './types.js';

/** A Drizzle table scoped by workspace. */
const NOTIFICATION_SCHEMA = `import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const notification = sqliteTable('notification', {
  id: integer('id').primaryKey(),
  name: text('name').notNull(),
  workspaceId: integer('workspace_id').notNull(),
});
`;

/** The drizzle-kit migration that creates the table: the DDL tenancy is read from. */
const NOTIFICATION_MIGRATION = 'CREATE TABLE notification (\n  id INTEGER PRIMARY KEY,\n  name TEXT NOT NULL,\n  workspace_id INTEGER NOT NULL\n);\n';

/** The schema and its migration, beside every query file. */
const NOTIFICATION_FILES = { 'schema.ts': NOTIFICATION_SCHEMA, 'drizzle/0000_init.sql': NOTIFICATION_MIGRATION };

/** The schema alone (`drizzle-kit push`: no migration SQL); the schema object declares the table. */
const NOTIFICATION_SCHEMA_ONLY = { 'schema.ts': NOTIFICATION_SCHEMA };

/** A query file head: the table and the Drizzle helpers. */
const QUERY_HEAD = `import { and, eq, gte } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import { notification } from './schema';

const db = drizzle(new Database('app.db'));
`;

/** A query file head for Drizzle's relational API (`db.query.<table>`), which needs the schema passed to drizzle(). */
const RELATIONAL_HEAD = `import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import * as schema from './schema';

const { notification } = schema;
const db = drizzle(new Database('app.db'), { schema });
`;

/** A workspace-scoped pages table: slug is UNIQUE on its own, customDomain is not. */
const PAGE_FILES = { 'schema.ts': `import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const page = sqliteTable('page', {
  id: integer('id').primaryKey(),
  workspaceId: integer('workspace_id').notNull(),
  slug: text('slug').notNull().unique(),
  customDomain: text('custom_domain').notNull(),
});
` };

/** A page query file whose one function's \`.where\` is the raw sql template \`predicate\`. */
const pageLookup = (predicate: string): string => `import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import { page } from './schema';

const db = drizzle(new Database('app.db'));

/** Finds the page a request names. */
export async function findPage(key: string) {
  return db.select().from(page).where(sql\`${predicate}\`).all();
}
`;

/** What an export-callback case says about the callback at line 7 that runs the query. */
const CALLBACK_AT_LINE_7 = 'the anonymous function at line 7 filters on no column';

/** A users table whose tenant_id is an auth provider's user id: unique on its own. */
const IDENTITY_MIGRATION = 'CREATE TABLE `user` (\n  `id` integer PRIMARY KEY,\n  `tenant_id` text(256),\n  `email` text\n);\nCREATE UNIQUE INDEX `user_tenant_id_unique` ON `user` (`tenant_id`);\n';

/** A pages table scoped by workspace: workspace_id is only part of a composite key. */
const SCOPED_MIGRATION = 'CREATE TABLE `page` (\n  `id` integer PRIMARY KEY,\n  `workspace_id` integer NOT NULL,\n  `slug` text\n);\nCREATE UNIQUE INDEX `page_workspace_slug` ON `page` (`workspace_id`, `slug`);\n';

/** A Drizzle users table whose tenantId field is `.unique()`: the JS spelling of an identity column. */
const IDENTITY_SCHEMA = `import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const user = sqliteTable('user', {
  id: integer('id').primaryKey(),
  tenantId: text('tenant_id', { length: 256 }).unique(),
  email: text('email'),
});
`;

/** A better-sqlite3 query file reading one row of `table` by id. */
const byIdQuery = (table: string): string => `import Database from 'better-sqlite3';

const db = new Database('app.db');

/** Reads one row by id. */
export function getById(id: number) {
  return db.prepare('SELECT * FROM ${table} WHERE id = ?').get(id);
}
`;

/** A Postgres migration (drizzle-kit style) creating a workspace-scoped notification table. */
const PG_NOTIFICATION_MIGRATION =
  'CREATE TABLE "notification" (\n  "id" serial PRIMARY KEY NOT NULL,\n  "workspace_id" integer NOT NULL,\n  "name" text\n);\n';

/** A pg query file reading notifications by name only. */
const PG_BY_NAME = `import { Pool } from 'pg';

const pool = new Pool();

/** Finds notifications by name. */
export async function findByName(name: string) {
  return pool.query('SELECT id FROM notification WHERE name = $1', [name]);
}
`;

/** Manifest drivers for two dialects: pg (used) beside mysql2 (declared, never imported). */
const PG_AND_MYSQL = { pg: '^8.11.0', mysql2: '^3.9.0', 'drizzle-orm': '^0.36.0' };

/** A drizzle-kit config naming the dialect its migrations are written in. */
const DRIZZLE_PG_CONFIG = `import { defineConfig } from 'drizzle-kit';

export default defineConfig({ dialect: 'postgresql', schema: './schema.ts', out: './drizzle' });
`;

/** A mappings table created with a named one-column UNIQUE on its natural key. */
const MAPPINGS_CREATE =
  'CREATE TABLE "product_mappings" (\n  "id" serial PRIMARY KEY NOT NULL,\n  "product_raw" text NOT NULL,\n  "label" text,\n' +
  '  CONSTRAINT "product_mappings_product_raw_unique" UNIQUE("product_raw")\n);\n';

/** A later migration giving the table a tenant column. */
const MAPPINGS_ADD_ORG = 'ALTER TABLE "product_mappings" ADD COLUMN "organization_id" varchar(255) NOT NULL;\n';

/** The same migration, also trading the global UNIQUE for one per organization. */
const MAPPINGS_PER_ORG =
  MAPPINGS_ADD_ORG +
  'ALTER TABLE "product_mappings" DROP CONSTRAINT "product_mappings_product_raw_unique";\n' +
  'ALTER TABLE "product_mappings" ADD CONSTRAINT "product_mappings_org_raw_unique" UNIQUE("organization_id","product_raw");\n';

/** A pg lookup of one mapping by its natural key only. */
const PG_BY_PRODUCT_RAW = `import { Pool } from 'pg';

const pool = new Pool();

/** Finds the mapping for a raw product name. */
export async function mappingFor(productRaw: string) {
  return pool.query('SELECT id, label FROM product_mappings WHERE product_raw = $1 LIMIT 1', [productRaw]);
}
`;

/** A pg query reading with `sql` in a typed function. */
const pgQuery = (sql: string): string => `import { Pool } from 'pg';

const pool = new Pool();

/** Reads the report row. */
export async function reportRow(id: number) {
  return pool.query(\`${sql}\`, [id]);
}
`;

/** Four CTEs, each one scalar, gathered by joining them ON true. */
const CTE_GATHER = `WITH a AS (SELECT max(price) AS p FROM products WHERE id = $1),
  b AS (SELECT count(*) AS n FROM orders WHERE product_id = $1),
  c AS (SELECT avg(score) AS s FROM reviews WHERE product_id = $1),
  d AS (SELECT min(created_at) AS t FROM shipments WHERE product_id = $1)
SELECT a.p, b.n, c.s, d.t FROM (SELECT 1) AS base
  LEFT JOIN a ON true LEFT JOIN b ON true LEFT JOIN c ON true LEFT JOIN d ON true`;

/** Five stored tables joined in one block (assembled from its lines: the
 *  sample is input to a test, not a query this file runs). */
const FIVE_TABLE_JOIN = [
  'SELECT o.id FROM orders o',
  '  JOIN customers c ON c.id = o.customer_id',
  '  JOIN products p ON p.id = o.product_id',
  '  JOIN reviews r ON r.product_id = p.id',
  '  JOIN shipments s ON s.order_id = o.id',
  '  WHERE o.id = $1',
].join('\n');

/** A better-sqlite3 file reading `columns` of every notification with a name, across workspaces. */
const sweep = (columns: string, from = 'notification'): string => `import Database from 'better-sqlite3';

const db = new Database('app.db');

/** Reads every notification with a name. */
export function named(name: string) {
  return db.prepare('SELECT ${columns} FROM ${from} WHERE name = ?').all(name);
}
`;

/** missing-org-filter cases: tenant predicates held in a const or a conditions array, and which tenant columns scope a table. */
export const DATA_ACCESS_CASES: CaseSamples = {
  'missing-org-filter': {
    valid: [
      { name: 'a read that selects the tenant column hands each row its workspace: a deliberate sweep', path: 'sweep.ts',
        code: sweep('workspace_id, name'), files: { 'drizzle/0000_init.sql': NOTIFICATION_MIGRATION }, ownProject: true },
      { name: 'a qualified, mixed-case tenant column is the tenant column', path: 'sweep.ts',
        code: sweep('n.Workspace_ID, n.name', 'notification n'), files: { 'drizzle/0000_init.sql': NOTIFICATION_MIGRATION }, ownProject: true },
      {
        name: 'a lookup by a column that is still UNIQUE on its own is a natural-key lookup',
        path: 'mappings.ts',
        code: PG_BY_PRODUCT_RAW,
        files: { 'migrations/0001_init.sql': MAPPINGS_CREATE, 'migrations/0002_org.sql': MAPPINGS_ADD_ORG },
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
      {
        name: 'a tenant predicate held in a const and passed to .where',
        path: 'list.ts',
        code: `${QUERY_HEAD}
/** Lists one workspace's notifications. */
export async function listNotifications(workspaceId: number) {
  const whereClause = eq(notification.workspaceId, workspaceId);
  return db.select().from(notification).where(whereClause).all();
}
`,
        files: NOTIFICATION_FILES,
        ownProject: true,
      },
      {
        name: 'a tenant predicate in a conditions array, combined into a const and(...)',
        path: 'list.ts',
        code: `${QUERY_HEAD}
/** Lists one workspace's recent notifications. */
export async function listRecent(workspaceId: number, since: number) {
  const conditions = [eq(notification.workspaceId, workspaceId), gte(notification.id, since)];
  const whereClause = and(...conditions);
  return db.select().from(notification).where(whereClause).all();
}
`,
        files: NOTIFICATION_FILES,
        ownProject: true,
      },
      {
        name: 'a tenant_id with a one-column unique index is an identity, not tenancy',
        path: 'repo.ts',
        code: byIdQuery('user'),
        files: { 'drizzle/0000_init.sql': IDENTITY_MIGRATION },
        ownProject: true,
        dependencies: { 'better-sqlite3': '^11.0.0' },
      },
      {
        name: 'a Drizzle tenantId field marked .unique() is an identity too, in its JS spelling',
        path: 'repo.ts',
        code: `import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import { user } from './schema';

const db = drizzle(new Database('app.db'));

/** Reads one user by id. */
export function getUser(id: number) {
  return db.select().from(user).where(eq(user.id, id)).get();
}
`,
        files: { 'schema.ts': IDENTITY_SCHEMA, 'drizzle/0000_init.sql': IDENTITY_MIGRATION },
        ownProject: true,
        dependencies: { 'better-sqlite3': '^11.0.0', 'drizzle-orm': '^0.36.0' },
      },
      {
        name: 'a relational query (db.query.t.findMany) whose where compares the tenant field is scoped',
        path: 'list.ts',
        code: `${RELATIONAL_HEAD}
/** Lists one workspace's notifications. */
export async function listNotifications(workspaceId: number) {
  return db.query.notification.findMany({ where: eq(notification.workspaceId, workspaceId) });
}
`,
        files: NOTIFICATION_FILES,
        ownProject: true,
      },
      {
        name: 'a relational where callback that renames eq (eq: eqWhere) still scopes by the tenant field',
        path: 'get.ts',
        code: `${RELATIONAL_HEAD}
/** Reads one notification of a workspace. */
export async function getNotification(workspaceId: number, id: number) {
  return db.query.notification.findFirst({
    where: (n, { and: andWhere, eq: eqWhere }) => andWhere(eqWhere(n.id, id), eqWhere(n.workspaceId, workspaceId)),
  });
}
`,
        files: NOTIFICATION_FILES,
        ownProject: true,
      },
      {
        name: 'a raw sql template comparing a UNIQUE column bare is a natural-key lookup',
        path: 'pages.ts',
        code: pageLookup('${page.slug} = ${key}'),
        files: PAGE_FILES,
        ownProject: true,
      },
      {
        name: 'a raw sql template comparing the tenant field (workspaceId) scopes the query',
        path: 'pages.ts',
        code: pageLookup('${page.customDomain} = ${key} AND ${page.workspaceId} = ${key}'),
        files: PAGE_FILES,
        ownProject: true,
      },
      {
        name: 'a case-folded UNIQUE column (lower(slug) = ...) is still a lookup by its key',
        path: 'pages.ts',
        code: pageLookup('lower(${page.slug}) = ${key}'),
        files: PAGE_FILES,
        ownProject: true,
      },
      {
        name: 'a Drizzle-only table (no migration SQL) is cleared by a workspaceId predicate',
        path: 'list.ts',
        code: `${QUERY_HEAD}
/** Lists one workspace's notifications. */
export async function listNotifications(workspaceId: number) {
  return db.select().from(notification).where(eq(notification.workspaceId, workspaceId)).all();
}
`,
        files: NOTIFICATION_SCHEMA_ONLY,
        ownProject: true,
      },
    ],
    invalid: [
      {
        name: 'a configured tenant table with no DDL names the tenant-column vocabulary in a sentence that reads',
        path: 'users.ts',
        code: "import { Pool } from 'pg';\nconst pool = new Pool();\n\n/** One user by email. */\nexport async function byEmail(email: string) {\n  return pool.query('SELECT name FROM users WHERE email = $1', [email]);\n}\n",
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        config: { 'data-access': { orgFilterTables: ['users'] } },
        count: 1,
        mentions: ['has no predicate on the tenant column ('],
      },
      {
        name: 'DROP CONSTRAINT takes back a UNIQUE: the per-organization key is no natural-key lookup',
        path: 'mappings.ts',
        code: PG_BY_PRODUCT_RAW,
        files: { 'migrations/0001_init.sql': MAPPINGS_CREATE, 'migrations/0002_org.sql': MAPPINGS_PER_ORG },
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        count: 1,
        // The message alone says what reaches other tenants and the fix.
        // The TypeScript reader does not record whether the WHERE value is the caller's, so the message does not claim it.
        mentions: ['no predicate on `organization_id`', 'filters only by product_raw', 'the matching rows of every tenant'],
      },
      {
        name: 'a query with no WHERE in an anonymous callback names the callback by its line and says it filters on no column',
        path: 'export.ts',
        code: `import { Pool } from 'pg';

const pool = new Pool();

/** Registers the nightly export of every mapping. */
export function registerExport(schedule: (job: () => Promise<unknown>) => void) {
  schedule(async () => {
    return pool.query('SELECT id, label FROM product_mappings');
  });
}
`,
        files: { 'migrations/0001_init.sql': MAPPINGS_CREATE, 'migrations/0002_org.sql': MAPPINGS_ADD_ORG },
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        count: 1,
        // A reader finds the function by its line; an internal coordinate key or "filters only by nothing" names nothing.
        mentions: ['no predicate on `organization_id`', CALLBACK_AT_LINE_7, 'the matching rows of every tenant'],
      },
      {
        name: 'a query that is the expression body of a one-line arrow is judged, not hidden by the call it is passed to',
        path: 'export.ts',
        code: `import { Pool } from 'pg';

const pool = new Pool();

/** Registers the nightly export of every mapping. */
export function registerExport(schedule: (job: () => Promise<unknown>) => void) {
  schedule(async () => pool.query('SELECT id, label FROM product_mappings'));
}
`,
        files: { 'migrations/0001_init.sql': MAPPINGS_CREATE, 'migrations/0002_org.sql': MAPPINGS_ADD_ORG },
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        count: 1,
        mentions: [CALLBACK_AT_LINE_7],
        at: { line: 7 },
      },
      {
        name: 'a query in a one-line block-bodied arrow is judged too',
        path: 'export.ts',
        code: `import { Pool } from 'pg';

const pool = new Pool();

/** Registers the nightly export of every mapping. */
export function registerExport(schedule: (job: () => Promise<unknown>) => void) {
  schedule(async () => { return pool.query('SELECT id, label FROM product_mappings'); });
}
`,
        files: { 'migrations/0001_init.sql': MAPPINGS_CREATE, 'migrations/0002_org.sql': MAPPINGS_ADD_ORG },
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        count: 1,
        mentions: [CALLBACK_AT_LINE_7],
        at: { line: 7 },
      },
      {
        name: "Go: an update by a caller's primary key says another tenant's key reaches that tenant's row",
        path: 'notes.go',
        code: `package data

import (
	"context"
	"database/sql"
)

// SetNote replaces one note's body.
func SetNote(ctx context.Context, db *sql.DB, id int64, body string) error {
	_, err := db.ExecContext(ctx, "UPDATE notes SET body = $1 WHERE id = $2", body, id)
	return err
}
`,
        files: { 'migrations/001_notes.sql': 'CREATE TABLE notes (\n  id BIGSERIAL PRIMARY KEY,\n  tenant_id TEXT NOT NULL,\n  body TEXT NOT NULL\n);\n' },
        ownProject: true,
        // The harness's root package.json names the dialect (case files live under src/).
        dependencies: { pg: '^8.11.0' },
        count: 1,
        mentions: ['no predicate on `tenant_id`', 'picks the row by its key (id), a value its caller passes', "another tenant's key changes that tenant's row"],
      },
      {
        name: 'a const predicate on a non-tenant column',
        path: 'list.ts',
        code: `${QUERY_HEAD}
/** Finds notifications by name in a workspace. */
export async function findByName(workspaceId: number, name: string) {
  const whereClause = eq(notification.name, name);
  return db.select().from(notification).where(whereClause).all();
}
`,
        files: NOTIFICATION_FILES,
        ownProject: true,
        count: 1,
        // A builder query's columns are not parsed: the message claims only that it skips the tenant column.
        mentions: ['findByName does not filter on the tenant column'],
      },
      {
        name: 'a relational query is judged like the builder form: the table is the member after query, not query',
        path: 'list.ts',
        code: `${RELATIONAL_HEAD}
/** Finds a notification by name. */
export async function findByName(name: string) {
  return db.query.notification.findFirst({ where: sql\`\${notification.name} = \${name}\` });
}
`,
        files: NOTIFICATION_FILES,
        ownProject: true,
        count: 1,
        mentions: ['SELECT on notification', 'findByName filters only by name, so'],
      },
      {
        name: 'a relational query on a handle held in a context object (ctx.db.query.t) is judged too',
        path: 'list.ts',
        code: `${RELATIONAL_HEAD}
/** Finds a notification by name through the request context. */
export async function findByName(ctx: { db: typeof db }, name: string) {
  return ctx.db.query.notification.findFirst({ where: eq(notification.name, name) });
}
`,
        files: NOTIFICATION_FILES,
        ownProject: true,
        count: 1,
        mentions: ['findByName does not filter on the tenant column'],
      },
      {
        name: 'a raw sql template on a non-unique column names the column it filters by',
        path: 'pages.ts',
        code: pageLookup('${page.customDomain} = ${key}'),
        files: PAGE_FILES,
        ownProject: true,
        count: 1,
        mentions: ['findPage filters only by customDomain, so'],
      },
      {
        name: 'a value interpolated beside a column is not a column, even when its property shares a UNIQUE column name',
        path: 'pages.ts',
        code: pageLookup('${key.slug} = ${page.customDomain}'),
        files: PAGE_FILES,
        ownProject: true,
        count: 1,
        mentions: ['findPage filters only by customDomain, so'],
      },
      {
        name: 'a raw sql template ORing a UNIQUE column with a non-unique one, each under lower(), is no key lookup',
        path: 'pages.ts',
        code: pageLookup('lower(${page.slug}) = ${key} OR lower(${page.customDomain}) = ${key}'),
        files: PAGE_FILES,
        ownProject: true,
        count: 1,
        mentions: ['findPage filters only by slug, customDomain, so'],
      },
      {
        name: 'a workspace_id that is only part of a composite unique key still scopes the table',
        path: 'repo.ts',
        code: byIdQuery('page'),
        files: { 'drizzle/0000_init.sql': SCOPED_MIGRATION },
        ownProject: true,
        dependencies: { 'better-sqlite3': '^11.0.0' },
      },
      {
        name: 'drizzle.config naming postgresql decides the dialect over imported pg + mysql2 drivers',
        path: 'list.ts',
        code: PG_BY_NAME,
        files: {
          'drizzle.config.ts': DRIZZLE_PG_CONFIG,
          'drizzle/0000_init.sql': PG_NOTIFICATION_MIGRATION,
          'legacy.ts': "import mysql from 'mysql2';\n\n/** The legacy reporting connection. */\nexport const legacy = mysql.createPool({});\n",
        },
        ownProject: true,
        dependencies: PG_AND_MYSQL,
        count: 1,
        mentions: ['notification'],
      },
      {
        name: 'a declared driver no file imports (mysql2) does not make the dialect ambiguous',
        path: 'list.ts',
        code: PG_BY_NAME,
        files: { 'drizzle/0000_init.sql': PG_NOTIFICATION_MIGRATION },
        ownProject: true,
        dependencies: PG_AND_MYSQL,
        count: 1,
        mentions: ['notification'],
      },
      {
        name: 'a Drizzle-only table (no migration SQL) declares tenancy through its workspace_id field',
        path: 'list.ts',
        code: `${QUERY_HEAD}
/** Finds notifications by name in a workspace. */
export async function findByName(workspaceId: number, name: string) {
  return db.select().from(notification).where(eq(notification.name, name)).all();
}
`,
        files: NOTIFICATION_SCHEMA_ONLY,
        ownProject: true,
        count: 1,
        mentions: ['notification'],
      },
      { name: 'the same read without the tenant column is a request read missing its scope', path: 'sweep.ts',
        code: sweep('id, name'), files: { 'drizzle/0000_init.sql': NOTIFICATION_MIGRATION }, ownProject: true, count: 1, mentions: ['notification'] },
      { name: 'counting the tenant column hands no row its workspace', path: 'sweep.ts',
        code: sweep('count(workspace_id), name'), files: { 'drizzle/0000_init.sql': NOTIFICATION_MIGRATION }, ownProject: true, count: 1, mentions: ['notification'] },
    ],
  },
  'sql-injection-risk': {
    invalid: [
      {
        name: 'Go: a held statement extended with a caller value, sent by a call whose own text names no SQL keyword',
        path: 'messages.go',
        code: `package data

import (
	"context"
	"database/sql"
)

// MessagesTagged extends its held statement with a caller's tag.
func MessagesTagged(ctx context.Context, db *sql.DB, minID int64, tag string) (*sql.Rows, error) {
	q := "SELECT id FROM messages WHERE id >= $1"
	q = q + " AND tag = '" + tag + "'"
	return db.QueryContext(ctx, q, minID)
}
`,
        count: 1,
      },
    ],
  },
  'unfiltered-query': {
    valid: [
      {
        name: 'a relational query filters through its options object: { where } is a WHERE',
        path: 'list.ts',
        code: `${RELATIONAL_HEAD}
/** Finds a notification by name. */
export async function findByName(name: string) {
  return db.query.notification.findFirst({ where: eq(notification.name, name) });
}
`,
        files: NOTIFICATION_FILES,
        ownProject: true,
      },
    ],
    invalid: [
      { name: 'a statement held in a variable and never run here is judged where it is written', path: 'held.ts',
        code: 'const db: D1Database = getDb();\n/** Deactivates every user. */\nexport const DEACTIVATE_ALL = "UPDATE users SET active = 0";\n', count: 1 },
      { name: 'a held statement the file runs is judged once, not where written and again where run', path: 'held.ts',
        code: 'const db: D1Database = getDb();\nconst deactivateAll = "UPDATE users SET active = 0";\ndb.query(deactivateAll);\n', count: 1 },
    ],
  },
  'complex-query': {
    valid: [
      {
        name: "joining the statement's own CTEs is no join of tables: each CTE body is its own block",
        path: 'report.ts',
        code: pgQuery(CTE_GATHER),
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
      },
    ],
    invalid: [
      {
        name: 'five stored tables joined in one block',
        path: 'report.ts',
        code: pgQuery(FIVE_TABLE_JOIN),
        ownProject: true,
        dependencies: { pg: '^8.11.0' },
        count: 1,
        mentions: ['joins 5 tables'],
      },
    ],
  },
};
