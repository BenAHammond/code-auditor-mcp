/**
 * The Go modules ecosystem: go.mod requires, the database import paths
 * goResolution.ts lists, the drivers that imply a SQL dialect, the tables Go
 * tools create, and how a .go file imports a module.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Dialect, WarehouseDialect } from '../../facts/sql.js';
import type { PackageEcosystem } from '../languageSupportTypes.js';
import { goDirectRequirements, parseGoRequires, readGoModules } from './goModules.js';
import { GO_DB_PACKAGES } from './goResolution.js';

/**
 * Go database drivers (module paths, any `/vN` major suffix) that imply a
 * single dialect — drivers only, as for npm: `database/sql` itself, `sqlx`,
 * `gorm`, `ent` and `river` target any dialect. Snowflake's driver names a
 * warehouse dialect ({@link GO_MODULE_WAREHOUSES}), not the project's own.
 */
const GO_MODULE_DIALECTS: Readonly<Record<string, Dialect>> = {
  'github.com/jackc/pgx': 'postgresql',
  'github.com/lib/pq': 'postgresql',
  'github.com/go-sql-driver/mysql': 'mysql',
  'github.com/mattn/go-sqlite3': 'sqlite',
  'modernc.org/sqlite': 'sqlite',
  'github.com/glebarez/go-sqlite': 'sqlite',
  'github.com/ncruces/go-sqlite3': 'sqlite',
  'zombiezen.com/go/sqlite': 'sqlite',
};

/** Go warehouse drivers (module paths, any `/vN` suffix) → their dialect. */
const GO_MODULE_WAREHOUSES: Readonly<Record<string, WarehouseDialect>> = {
  'github.com/snowflakedb/gosnowflake': 'snowflake',
};

/** Go modules (any `/vN` suffix) → the tables the tool creates. */
const GO_TOOL_TABLES: Readonly<Record<string, readonly string[]>> = {
  'github.com/golang-migrate/migrate': ['schema_migrations'],
  'github.com/pressly/goose': ['goose_db_version'],
  'github.com/amacneil/dbmate': ['schema_migrations'],
  'github.com/riverqueue/river': ['river_job', 'river_leader', 'river_migration', 'river_queue', 'river_client', 'river_client_queue'],
};

/** A module path without its `/vN` major-version suffix. */
const unversioned = (modulePath: string): string => modulePath.replace(/\/v\d+$/, '');

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The Go modules ecosystem the Go adapter declares. */
export const GO_MODULES_ECOSYSTEM: PackageEcosystem = {
  id: 'go',
  manifest: 'go.mod',
  dependencies: (text) => parseGoRequires(text),
  databasePackages: GO_DB_PACKAGES,
  // Standard library: no dot in the first path element (Go's own rule), never
  // in go.mod. Otherwise the module that contains the import path provides it.
  providedBy: (pkg, declared) =>
    !pkg.split('/')[0].includes('.') || [...declared].some((mod) => pkg === mod || pkg.startsWith(`${mod}/`)),
  projectDependencies(projectRoot, corpusFiles) {
    const required = new Set<string>();
    for (const mod of readGoModules(projectRoot, corpusFiles)) {
      try {
        for (const name of goDirectRequirements(readFileSync(path.join(mod.dir, 'go.mod'), 'utf8'))) required.add(name);
      } catch {
        // Unreadable go.mod: no Go requirements from this module.
      }
    }
    return [...required];
  },
  dialectOf: (dependency) => GO_MODULE_DIALECTS[unversioned(dependency)] ?? null,
  warehouseOf: (dependency) => GO_MODULE_WAREHOUSES[unversioned(dependency)] ?? null,
  toolTablesOf: (dependency) => GO_TOOL_TABLES[unversioned(dependency)] ?? [],
  ownsSource: (file) => file.endsWith('.go'),
  importsPackage: (text, dependency) => new RegExp(`"${escapeRe(dependency)}(?:/[^"]*)?"`).test(text),
};
