/**
 * Dialect evidence beyond the driver list: what a migration tool's own config
 * says the database is, and which declared drivers the code actually imports.
 *
 * A migration tool's config (drizzle.config `dialect`, a Prisma datasource
 * `provider`) is the authority for the SQL its migrations are written in, so
 * it outranks driver inference. A driver the manifest declares but no source
 * file imports names no dialect when another declared driver is imported.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Dialect } from '../../facts/sql.js';

/** drizzle-kit `dialect` values → the dialect their SQL is written in. */
const DRIZZLE_DIALECTS: Readonly<Record<string, Dialect>> = {
  postgresql: 'postgresql',
  mysql: 'mysql',
  singlestore: 'mysql',
  sqlite: 'sqlite',
  turso: 'sqlite',
};

/** drizzle-kit 0.20-era `driver` values, read only when the config names no `dialect`. */
const DRIZZLE_LEGACY_DRIVERS: Readonly<Record<string, Dialect>> = {
  pg: 'postgresql',
  mysql2: 'mysql',
  'better-sqlite': 'sqlite',
  libsql: 'sqlite',
  turso: 'sqlite',
  d1: 'sqlite',
};

/** Prisma datasource `provider` values with a SQL dialect we parse. */
const PRISMA_PROVIDERS: Readonly<Record<string, Dialect>> = {
  postgresql: 'postgresql',
  postgres: 'postgresql',
  cockroachdb: 'postgresql',
  mysql: 'mysql',
  sqlite: 'sqlite',
};

const DRIZZLE_CONFIG_RE = /^drizzle\.config\.(?:[cm]?[jt]s|json)$/;
const DRIZZLE_DIALECT_RE = /["']?\bdialect["']?\s*:\s*["'`]([a-z]+)["'`]/;
const DRIZZLE_DRIVER_RE = /["']?\bdriver["']?\s*:\s*["'`]([a-z0-9-]+)["'`]/;
const PRISMA_DATASOURCE_RE = /\bdatasource\s+\w+\s*\{([^}]*)\}/g;
const PRISMA_PROVIDER_RE = /\bprovider\s*=\s*["']([a-z]+)["']/;
const JS_SOURCE_RE = /\.(?:[cm]?[jt]sx?)$/;

/**
 * Read a file, or null when no file is at that path. Candidate config paths
 * are probed, so absence is normal; any other read failure is thrown.
 *
 * @param file - Absolute path.
 * @returns The text, or null when the path does not exist.
 */
function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
}

/**
 * The dialect one drizzle config names: its `dialect`, or failing that its
 * legacy `driver`.
 *
 * @param text - The config source.
 * @returns The dialect, or null when it names none we parse.
 */
export function drizzleConfigDialect(text: string): Dialect | null {
  const dialect = DRIZZLE_DIALECT_RE.exec(text)?.[1];
  if (dialect) return DRIZZLE_DIALECTS[dialect] ?? null;
  const driver = DRIZZLE_DRIVER_RE.exec(text)?.[1];
  return driver ? (DRIZZLE_LEGACY_DRIVERS[driver] ?? null) : null;
}

/**
 * The dialects a Prisma schema's datasource blocks name. A generator's
 * `provider` (`prisma-client-js`) is not a datasource and is not read.
 *
 * @param text - The .prisma source.
 * @returns Each dialect a datasource names.
 */
export function prismaDatasourceDialects(text: string): Dialect[] {
  const out: Dialect[] = [];
  for (const block of text.replace(/\/\/[^\n]*/g, '').matchAll(PRISMA_DATASOURCE_RE)) {
    const provider = PRISMA_PROVIDER_RE.exec(block[1])?.[1];
    const dialect = provider ? PRISMA_PROVIDERS[provider] : undefined;
    if (dialect) out.push(dialect);
  }
  return out;
}

/**
 * The dialects the project's migration-tool configs declare, each with the
 * file that declares it: drizzle.config.* and Prisma datasources, found in
 * the package dirs (and their `prisma/schema.prisma`) and among the corpus
 * files.
 *
 * @param packageDirs - Absolute dirs of the root and each package owning a corpus file.
 * @param corpusFiles - The corpus files (absolute paths).
 * @returns Dialect → the file names of the configs naming it.
 */
export function toolConfigDialects(packageDirs: readonly string[], corpusFiles: readonly string[]): Map<Dialect, string[]> {
  const files = new Set<string>();
  for (const dir of packageDirs) {
    for (const ext of ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs', 'json']) files.add(path.join(dir, `drizzle.config.${ext}`));
    files.add(path.join(dir, 'prisma', 'schema.prisma'));
  }
  for (const f of corpusFiles) {
    if (DRIZZLE_CONFIG_RE.test(path.basename(f)) || f.endsWith('.prisma')) files.add(f);
  }
  const byDialect = new Map<Dialect, string[]>();
  for (const file of files) {
    const text = readOrNull(file);
    if (text === null) continue;
    const named = file.endsWith('.prisma') ? prismaDatasourceDialects(text) : [drizzleConfigDialect(text)];
    for (const dialect of named) {
      if (!dialect) continue;
      const list = byDialect.get(dialect) ?? [];
      const label = path.basename(file);
      if (!list.includes(label)) list.push(label);
      byDialect.set(dialect, list);
    }
  }
  return byDialect;
}

/**
 * Escape a string for use inside a RegExp.
 *
 * @param s - The literal text.
 * @returns The escaped pattern.
 */
function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Which of the given npm packages and Go modules a corpus file imports. An
 * npm package counts when a JS/TS file imports it or a subpath of it (`from`,
 * `require(`, `import(`); a Go module when a .go file names an import path
 * under it.
 *
 * @param npmNames - Declared npm driver package names.
 * @param goModules - Declared Go driver module paths.
 * @param corpusFiles - The corpus files (absolute paths).
 * @returns The names and module paths some corpus file imports.
 */
export function importedDrivers(npmNames: readonly string[], goModules: readonly string[], corpusFiles: readonly string[]): Set<string> {
  const npm = npmNames.map((name) => ({
    name,
    re: new RegExp(`(?:\\bfrom\\s*|\\brequire\\s*\\(\\s*|\\bimport\\s*\\(\\s*|^\\s*import\\s+)["']${escapeRe(name)}(?:/[^"']*)?["']`, 'm'),
  }));
  const go = goModules.map((name) => ({ name, re: new RegExp(`"${escapeRe(name)}(?:/[^"]*)?"`) }));
  const found = new Set<string>();
  for (const file of corpusFiles) {
    const probes = JS_SOURCE_RE.test(file) ? npm : file.endsWith('.go') ? go : [];
    const pending = probes.filter((p) => !found.has(p.name));
    if (pending.length === 0) continue;
    const text = readOrNull(file);
    if (text === null) continue;
    for (const p of pending) if (p.re.test(text)) found.add(p.name);
  }
  return found;
}
