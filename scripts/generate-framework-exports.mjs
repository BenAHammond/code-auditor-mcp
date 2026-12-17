#!/usr/bin/env node
/**
 * Generate `src/phase/framework-exports.json` from an installed Next.js, never
 * from a hand-maintained list: for each file a framework loads by name, the
 * export names the framework itself defines. `value-documentation` reads it so
 * `export const onRequestError = …` in instrumentation.ts, or
 * `export const dynamic = 'force-dynamic'` in a page, is not reported as an
 * undocumented value: the framework documents what those names mean.
 *
 * Every name comes from Next's own code:
 *   - export names its TypeScript plugin allows in an app entry file
 *     (`ALLOWED_EXPORTS`, `LEGACY_CONFIG_EXPORT`),
 *   - the route segment config keys (`AppSegmentConfigSchemaKeys`),
 *   - the route handler methods (`HTTP_METHODS`),
 *   - the instrumentation hooks (the members of its `InstrumentationModule`
 *     type), and
 *   - the file names: the instrumentation/middleware/proxy filename constants,
 *     the TypeScript plugin's app entry-file pattern (page, layout) and its
 *     route-handler predicate (route).
 * A source that is missing or has changed shape fails loudly; nothing falls
 * back to a guess.
 *
 * Regenerate with (any directory holding an installed `next`):
 *
 *   node scripts/generate-framework-exports.mjs [path/to/node_modules/next] [out.json]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outPath = process.argv[3] ? path.resolve(process.argv[3]) : path.join(__dirname, '..', 'src', 'phase', 'framework-exports.json');

/**
 * The installed `next` package directory: the argument, else the one Node
 * resolves from the working directory.
 *
 * @param {string | undefined} arg - An explicit package directory.
 * @returns {string} The package directory.
 */
function nextDir(arg) {
  if (arg) return path.resolve(arg);
  const require = createRequire(path.join(process.cwd(), 'noop.js'));
  return path.dirname(require.resolve('next/package.json'));
}

/**
 * Fail loudly: a source has moved or changed shape.
 *
 * @param {string} what - What could not be read.
 * @returns {never}
 */
function fail(what) {
  console.error(`generate-framework-exports: ${what}`);
  process.exit(1);
}

/**
 * The string members of an exported array, checked.
 *
 * @param {unknown} value - The export.
 * @param {string} name - Its name, for the error.
 * @returns {string[]} The strings.
 */
function strings(value, name) {
  if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) fail(`${name} is not a string array`);
  return value;
}

/**
 * The property names of `export type InstrumentationModule = { … }`, read with
 * the TypeScript parser from Next's declaration file.
 *
 * @param {string} file - The declaration file.
 * @returns {string[]} Its member names.
 */
function instrumentationHooks(file) {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  for (const statement of source.statements) {
    if (ts.isTypeAliasDeclaration(statement) && statement.name.text === 'InstrumentationModule' && ts.isTypeLiteralNode(statement.type)) {
      return statement.type.members.map((m) => (m.name && ts.isIdentifier(m.name) ? m.name.text : fail('an InstrumentationModule member has no plain name')));
    }
  }
  return fail(`no \`type InstrumentationModule = { … }\` in ${file}`);
}

/**
 * The first group of a pattern in a module's source text.
 *
 * @param {string} file - The module.
 * @param {RegExp} pattern - A pattern with one capture group.
 * @returns {string} The captured text.
 */
function captured(file, pattern) {
  const match = readFileSync(file, 'utf8').match(pattern);
  return match ? match[1] : fail(`${pattern} not found in ${file}`);
}

const dir = nextDir(process.argv[2]);
const require = createRequire(path.join(dir, 'package.json'));
const { version } = require('./package.json');
const dist = (p) => path.join(dir, 'dist', p);

const plugin = require(dist('server/typescript/constant.js'));
const allowed = strings(plugin.ALLOWED_EXPORTS, 'ALLOWED_EXPORTS');
const legacyConfig = typeof plugin.LEGACY_CONFIG_EXPORT === 'string' ? plugin.LEGACY_CONFIG_EXPORT : fail('LEGACY_CONFIG_EXPORT');
const segmentConfig = strings(require(dist('build/segment-config/app/app-segment-config.js')).AppSegmentConfigSchemaKeys, 'AppSegmentConfigSchemaKeys');
const httpMethods = strings(require(dist('server/web/http.js')).HTTP_METHODS, 'HTTP_METHODS');
const constants = require(dist('lib/constants.js'));
const hookFile = (name) => (typeof constants[name] === 'string' ? constants[name] : fail(name));
const entryStems = captured(dist('server/typescript/utils.js'), /isAppEntryFile\s*=\s*\(filePath\)\s*=>\s*\{[\s\S]*?\/\^\(([a-z|-]+)\)\\\./).split('|');
const routeStem = captured(dist('lib/is-app-route-route.js'), /endsWith\(['"]\/([a-z-]+)['"]\)/);

const sorted = (names) => [...new Set(names)].sort();
const table = {
  next: {
    source: `next@${version}`,
    package: 'next',
    files: [
      { stems: [hookFile('INSTRUMENTATION_HOOK_FILENAME')], appDir: false, exports: sorted(instrumentationHooks(dist('server/instrumentation/types.d.ts'))) },
      { stems: sorted([hookFile('MIDDLEWARE_FILENAME'), hookFile('PROXY_FILENAME')]), appDir: false, exports: sorted([legacyConfig, hookFile('MIDDLEWARE_FILENAME'), hookFile('PROXY_FILENAME')]) },
      { stems: sorted(entryStems), appDir: true, exports: sorted([...allowed, ...segmentConfig]) },
      { stems: [routeStem], appDir: true, exports: sorted([...segmentConfig, ...httpMethods]) },
    ],
  },
};

writeFileSync(outPath, JSON.stringify(table, null, 2) + '\n');
console.log(`wrote ${path.relative(process.cwd(), outPath)} from next@${version}`);
