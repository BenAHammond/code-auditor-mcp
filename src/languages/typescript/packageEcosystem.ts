/**
 * The npm ecosystem: package.json dependency groups, the database packages
 * tsEcosystem.ts lists, the drivers that imply a SQL dialect, the tables npm
 * tools create, and how a JS/TS file imports a package.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Dialect, WarehouseDialect } from '../../facts/sql.js';
import type { PackageEcosystem } from '../languageSupportTypes.js';
import { DB_PACKAGES } from './tsEcosystem.js';
import { packageDirsOf } from '../../utils/installedPackage.js';
import { resolveVendorSurfaces } from './vendorSurfaces.js';

/**
 * npm/TypeScript database drivers that imply a *single* dialect. This is
 * deliberately drivers only, not query builders or ORMs: `knex`, `kysely`,
 * `drizzle-orm` and `@prisma/client` target any dialect, and `mongodb` /
 * `mongoose` are not SQL — none of them name a dialect, so none is mapped.
 */
/** npm warehouse drivers → their dialect. */
const PACKAGE_WAREHOUSES: Readonly<Record<string, WarehouseDialect>> = {
  'snowflake-sdk': 'snowflake',
};

const PACKAGE_DIALECTS: Readonly<Record<string, Dialect>> = {
  // PostgreSQL drivers.
  pg: 'postgresql',
  postgres: 'postgresql',
  'pg-pool': 'postgresql',
  'pg-promise': 'postgresql',
  '@neondatabase/serverless': 'postgresql',
  '@vercel/postgres': 'postgresql',
  // MySQL drivers.
  mysql2: 'mysql',
  mysql: 'mysql',
  mariadb: 'mysql',
  '@planetscale/database': 'mysql',
  // SQLite drivers.
  'better-sqlite3': 'sqlite',
  'bun:sqlite': 'sqlite',
  'node:sqlite': 'sqlite',
  sqlite3: 'sqlite',
  '@libsql/client': 'sqlite',
  '@cloudflare/d1': 'sqlite',
};

/** npm packages → the tables the tool creates. */
const NPM_TOOL_TABLES: Readonly<Record<string, readonly string[]>> = {
  knex: ['knex_migrations', 'knex_migrations_lock'],
  prisma: ['_prisma_migrations'],
  'node-pg-migrate': ['pgmigrations'],
  dbmate: ['schema_migrations'],
};

/** A JavaScript or TypeScript source file. */
const JS_SOURCE_RE = /\.(?:[cm]?[jt]sx?)$/;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The npm ecosystem the TypeScript adapter declares. */
export const NPM_ECOSYSTEM: PackageEcosystem = {
  id: 'ts',
  manifest: 'package.json',
  dependencies(text) {
    const pkg = JSON.parse(text) as Record<'dependencies' | 'devDependencies' | 'peerDependencies', Record<string, unknown> | undefined>;
    return [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies].flatMap((group) => Object.keys(group ?? {}));
  },
  databasePackages: DB_PACKAGES,
  // A runtime built-in (`node:sqlite`, `bun:sqlite`) is never in package.json.
  providedBy: (pkg, declared) => /^[a-z]+:/.test(pkg) || declared.has(pkg),
  projectDependencies(projectRoot, corpusFiles) {
    const names = new Set<string>();
    for (const dir of packageDirsOf(projectRoot, corpusFiles)) {
      try {
        const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
          dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown>;
        };
        for (const name of Object.keys({ ...(manifest.dependencies ?? {}), ...(manifest.devDependencies ?? {}) })) names.add(name);
      } catch {
        // No readable package.json here: no npm dependencies from this package.
      }
    }
    return [...names];
  },
  dialectOf: (dependency) => PACKAGE_DIALECTS[dependency] ?? null,
  warehouseOf: (dependency) => PACKAGE_WAREHOUSES[dependency] ?? null,
  toolTablesOf: (dependency) => NPM_TOOL_TABLES[dependency] ?? [],
  ownsSource: (file) => JS_SOURCE_RE.test(file),
  vendorSurfaces: (projectRoot) => resolveVendorSurfaces(projectRoot),
  importsPackage: (text, dependency) =>
    new RegExp(`(?:\\bfrom\\s*|\\brequire\\s*\\(\\s*|\\bimport\\s*\\(\\s*|^\\s*import\\s+)["']${escapeRe(dependency)}(?:/[^"']*)?["']`, 'm').test(text),
};
