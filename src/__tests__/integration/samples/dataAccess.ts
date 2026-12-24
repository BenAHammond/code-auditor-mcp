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

/** missing-org-filter cases: tenant predicates held in a const or a conditions array, and which tenant columns scope a table. */
export const DATA_ACCESS_CASES: CaseSamples = {
  'missing-org-filter': {
    valid: [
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
};
