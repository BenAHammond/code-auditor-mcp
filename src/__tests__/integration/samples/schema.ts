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

/** unknown-table and table-naming-convention cases: when the catalog is trusted to call a reference unknown, and which names a reference is judged by. */
export const SCHEMA_CASES: CaseSamples = {
  'unknown-table': {
    valid: [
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
    ],
    invalid: [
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
    ],
    invalid: [],
  },
};
