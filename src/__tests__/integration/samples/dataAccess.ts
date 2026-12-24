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

/** A query file head: the table and the Drizzle helpers. */
const QUERY_HEAD = `import { and, eq, gte } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import { notification } from './schema';

const db = drizzle(new Database('app.db'));
`;

/** missing-org-filter cases: tenant predicates held in a const or a conditions array. */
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
    ],
  },
};
