/**
 * Dialect detection — the SQL-content facts' honest up-front gate.
 *
 * Spec 70 (SQL as a parsed format) closes on a hard rule: no silent wrong
 * answers. `parseSql` requires a {@link Dialect}, and before this module the
 * dialect came *only* from a project's explicit `databaseType` config. A repo
 * that names no dialect — which is nearly every real repo — never reached the
 * parser at all: the twelve converted SQL-content sites derived from an AST that
 * was never built, and their facts silently read as "no tables / no write / no
 * filter". The parse-failure measurement passed a dialect explicitly per corpus;
 * the real pipeline did not, so its rates did not describe what a user gets.
 *
 * The fix is detection, not configuration. A repo's *declared dependencies*
 * name its database: `pg` / `@neondatabase/serverless` is postgres,
 * `better-sqlite3` / `bun:sqlite` / a D1 binding is sqlite, `mysql2` is mysql.
 * This is the same manifest the package-manifest surface (R4) validates against.
 * Explicit config overrides it. Only when nothing in the manifest indicates a
 * dialect does {@link detectDialect} return a null dialect with a named reason —
 * the caller turns that into a `cannot-fire` diagnostic ("dialect undetermined"),
 * which is honest abstention rather than the silent empty set of facts it was.
 *
 * There is no hardcoded default. A manifest that names *multiple* dialects
 * (`pg` and `mysql2` together) is also honest abstention — an `ambiguous`
 * reason, never a guess at whichever package sorts first.
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Dialect } from '../../facts/sql.js';
import { readGoModules } from '../go/goModules.js';
import { packageRootOf } from '../../utils/installedPackage.js';
import { parseJsonc } from '../../utils/jsonc.js';
import { importedDrivers, toolConfigDialects } from './declaredDialect.js';

/** The result of dialect detection: a resolved dialect, or null + a named reason. */
export interface DialectDetection {
  /** The detected dialect, or null when the manifest indicates none / too many. */
  readonly dialect: Dialect | null;
  /** The named reason when `dialect` is null (used in cannot-fire messages). */
  readonly reason: string | null;
}

/**
 * npm/TypeScript database drivers that imply a *single* dialect. This is
 * deliberately drivers only, not query builders or ORMs: `knex`, `kysely`,
 * `drizzle-orm` and `@prisma/client` target any dialect, and `mongodb` /
 * `mongoose` are not SQL — none of them name a dialect, so none is mapped.
 */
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

/** The reason when no manifest names a database driver. */
export const NO_DRIVER_REASON = 'dialect undetermined (no database driver in package.json, wrangler config or go.mod)';

/**
 * Go database drivers (module paths, any `/vN` major suffix) that imply a
 * single dialect — drivers only, as for npm: `database/sql` itself, `sqlx`,
 * `gorm`, `ent` and `river` target any dialect. Snowflake's driver names a
 * dialect the parser does not support, so it is not mapped.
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

/**
 * The module paths a `go.mod` requires directly: `require x v` lines and
 * `require ( … )` blocks, minus `// indirect` entries (a transitive dependency
 * is not a driver this module opens).
 *
 * @param text - The contents of a go.mod file.
 * @returns The directly required module paths.
 */
export function goDirectRequirements(text: string): string[] {
  const out: string[] = [];
  let inBlock = false;
  for (const raw of text.split('\n')) {
    const indirect = /\/\/\s*indirect\b/.test(raw);
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (inBlock) {
      if (line === ')') { inBlock = false; continue; }
      const m = /^(\S+)\s+\S+/.exec(line);
      if (m && !indirect) out.push(m[1]);
      continue;
    }
    if (/^require\s*\($/.test(line)) { inBlock = true; continue; }
    const single = /^require\s+(\S+)\s+\S+/.exec(line);
    if (single && !indirect) out.push(single[1]);
  }
  return out;
}

/** The dialect a Go module path names (its `/vN` suffix ignored), or null. */
function dialectForGoModule(modulePath: string): Dialect | null {
  return GO_MODULE_DIALECTS[modulePath.replace(/\/v\d+$/, '')] ?? null;
}

/**
 * The dialect a single DB-driver package names, or null when the package is not
 * a single-dialect driver — a cross-dialect ORM/query-builder (`knex`,
 * `kysely`, `drizzle-orm`, `@prisma/client`), a non-SQL store (`mongodb`), or
 * any package outside the map. This is the per-call-site companion to
 * {@link detectDialect}: a receiver traced to `pg` is postgres, to `mysql2` is
 * mysql, to `better-sqlite3` is sqlite, and to `knex` names no dialect (the
 * caller falls back to repo-level detection, or abstains).
 *
 * @param packageName The base npm package name (no subpath — `pg`, not
 *   `pg/lib`; `@neondatabase/serverless`, not its subpaths).
 */
export function dialectForPackage(packageName: string): Dialect | null {
  return PACKAGE_DIALECTS[packageName] ?? null;
}

/** Whether a Wrangler JSON config object binds at least one D1 database, at the top level or in an `env.<name>` section. */
function jsonConfigBindsD1(config: unknown): boolean {
  if (!config || typeof config !== 'object') return false;
  const bindsD1 = (section: unknown): boolean =>
    !!section && typeof section === 'object' && Array.isArray((section as { d1_databases?: unknown }).d1_databases)
    && ((section as { d1_databases: unknown[] }).d1_databases.length > 0);
  if (bindsD1(config)) return true;
  const envs = (config as { env?: unknown }).env;
  return !!envs && typeof envs === 'object' && Object.values(envs).some(bindsD1);
}

/**
 * True when the project's Wrangler config declares a D1 binding: `[[d1_databases]]`
 * (or `[[env.<name>.d1_databases]]`) in wrangler.toml, or a non-empty
 * `d1_databases` (top level or under `env.<name>`) in wrangler.jsonc /
 * wrangler.json. A D1 binding is SQLite; the binding table is the definitive
 * signal (Workers types alone do not imply D1 — a Worker may use only KV/R2).
 * An unreadable or unparseable config declares nothing.
 */
function wranglerDeclaresD1(projectRoot: string): boolean {
  try {
    if (/^\[\[(env\.[^\]]+\.)?d1_databases\]\]/im.test(readFileSync(path.join(projectRoot, 'wrangler.toml'), 'utf8'))) return true;
  } catch {
    // No wrangler.toml.
  }
  for (const name of ['wrangler.jsonc', 'wrangler.json']) {
    try {
      if (jsonConfigBindsD1(parseJsonc(readFileSync(path.join(projectRoot, name), 'utf8')))) return true;
    } catch {
      // Missing or unparseable: no binding from this file.
    }
  }
  return false;
}

/**
 * The npm package directories whose manifests speak for the corpus: the project
 * root plus the nearest `package.json` directory of each corpus file inside the
 * project. A workspace package (`workers/api/package.json` beside its own
 * wrangler config) declares its driver or D1 binding there, not at the root.
 *
 * @param projectRoot The project directory.
 * @param corpusFiles The corpus files (absolute paths).
 * @returns The package directories, each listed once, the root first.
 */
function npmPackageDirs(projectRoot: string, corpusFiles: readonly string[]): string[] {
  const root = path.resolve(projectRoot);
  const dirs = new Set<string>([root]);
  for (const file of corpusFiles) {
    const dir = packageRootOf(file);
    if (dir && dir.startsWith(root + path.sep)) dirs.add(dir);
  }
  return [...dirs];
}

/** The packages a project depends on directly, per ecosystem. */
export interface ManifestDependencies {
  /** `package.json` dependencies + devDependencies at the project root and in each workspace package owning a corpus file. */
  readonly npm: readonly string[];
  /** Direct requirements of each Go module owning a corpus `.go` file. */
  readonly go: readonly string[];
}

/**
 * The direct dependencies the project's manifests declare: the
 * `package.json` (dependencies + devDependencies) of the root and of each
 * package owning a corpus file, and the go.mod of each Go module that owns a
 * corpus file. A missing or unreadable manifest declares nothing.
 *
 * @param projectRoot The project directory containing package.json.
 * @param corpusFiles The corpus files (absolute paths); their Go modules' go.mod files are read.
 * @returns The npm package names and Go module paths, each listed once.
 */
export function manifestDependencies(projectRoot: string, corpusFiles: readonly string[] = []): ManifestDependencies {
  const npm = new Set<string>();
  for (const dir of npmPackageDirs(projectRoot, corpusFiles)) {
    try {
      const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown>;
      };
      for (const name of Object.keys({ ...(manifest.dependencies ?? {}), ...(manifest.devDependencies ?? {}) })) npm.add(name);
    } catch {
      // No readable package.json here: no npm dependencies from this package.
    }
  }
  const go = new Set<string>();
  for (const mod of readGoModules(projectRoot, corpusFiles)) {
    try {
      for (const required of goDirectRequirements(readFileSync(path.join(mod.dir, 'go.mod'), 'utf8'))) go.add(required);
    } catch {
      // Unreadable go.mod: no Go requirements from this module.
    }
  }
  return { npm: [...npm], go: [...go] };
}

/**
 * Detect a project's SQL dialect from its dependency manifests. Reads, at the
 * root and in each package owning a corpus file, `package.json`
 * `dependencies` + `devDependencies` and the Wrangler config
 * (wrangler.toml / wrangler.jsonc / wrangler.json, for a Cloudflare D1 binding), and the direct requirements of each Go module that
 * owns a corpus `.go` file. Returns a null dialect with a named reason when the
 * manifests name no dialect or more than one — never a guessed default.
 *
 * Two signals settle it before the driver list does:
 * 1. A migration tool's config naming its dialect (drizzle.config `dialect`,
 *    a Prisma datasource `provider`) is the authority for the SQL its
 *    migrations are written in. One named dialect decides.
 * 2. When declared drivers name several dialects, a driver no corpus file
 *    imports is dropped, as long as some declared driver is imported.
 *
 * @param projectRoot The project directory containing package.json / wrangler.toml.
 * @param corpusFiles The corpus files (absolute paths); their Go modules' go.mod
 *   files are read.
 * @returns The detected dialect (or null with a reason when none or more than one is named).
 */
export function detectDialect(projectRoot: string, corpusFiles: readonly string[] = []): DialectDetection {
  const packageDirs = npmPackageDirs(projectRoot, corpusFiles);
  const declared = toolConfigDialects(packageDirs, corpusFiles);
  if (declared.size === 1) return { dialect: [...declared.keys()][0], reason: null };
  if (declared.size > 1) {
    const detail = [...declared].map(([d, files]) => `${d} via ${files.join(', ')}`).join('; ');
    return { dialect: null, reason: `dialect undetermined (migration tool configs disagree: ${detail})` };
  }
  const byDialect = new Map<Dialect, string[]>();
  const note = (dialect: Dialect, source: string): void => {
    const list = byDialect.get(dialect) ?? [];
    if (!list.includes(source)) list.push(source);
    byDialect.set(dialect, list);
  };
  const deps = manifestDependencies(projectRoot, corpusFiles);
  for (const name of deps.npm) {
    const dialect = PACKAGE_DIALECTS[name];
    if (dialect) note(dialect, name);
  }
  if (packageDirs.some(wranglerDeclaresD1)) note('sqlite', 'wrangler d1_databases');
  for (const required of deps.go) {
    const dialect = dialectForGoModule(required);
    if (dialect) note(dialect, required);
  }

  if (byDialect.size > 1) dropUnimportedDrivers(byDialect, deps, corpusFiles);
  const dialects = [...byDialect.keys()];
  if (dialects.length === 1) {
    return { dialect: dialects[0], reason: null };
  }
  if (dialects.length > 1) {
    const detail = dialects
      .map((d) => `${d} via ${(byDialect.get(d) as string[]).join(', ')}`)
      .join('; ');
    return { dialect: null, reason: `dialect undetermined (ambiguous drivers: ${detail})` };
  }
  return {
    dialect: null,
    reason: NO_DRIVER_REASON,
  };
}

/**
 * Drop, in place, every dialect whose declared drivers no corpus file imports,
 * when some declared driver is imported. Wrangler's D1 binding is config, not
 * an import, so it always stays. When nothing is imported, nothing is dropped.
 *
 * @param byDialect - Dialect → the driver names (or `wrangler d1_databases`) naming it.
 * @param deps - The manifests' npm packages and Go modules.
 * @param corpusFiles - The corpus files (absolute paths).
 */
function dropUnimportedDrivers(byDialect: Map<Dialect, string[]>, deps: ManifestDependencies, corpusFiles: readonly string[]): void {
  const sources = [...byDialect.values()].flat();
  const imported = importedDrivers(
    sources.filter((s) => deps.npm.includes(s)),
    sources.filter((s) => deps.go.includes(s)),
    corpusFiles,
  );
  if (imported.size === 0) return;
  for (const [dialect, names] of byDialect) {
    if (!names.some((n) => imported.has(n) || n === 'wrangler d1_databases')) byDialect.delete(dialect);
  }
}
