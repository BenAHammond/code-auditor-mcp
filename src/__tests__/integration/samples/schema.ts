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

/** unknown-table and table-naming-convention cases: when the catalog is trusted to call a reference unknown, and which names a reference is judged by. */
export const SCHEMA_CASES: CaseSamples = {
  'unknown-table': {
    valid: [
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
};
