/**
 * The one table from a path to its format, by extension: every step that needs
 * a file's format (or its language's registry entry) asks here.
 */

import type { Format } from '../facts/format.js';
import { TYPESCRIPT_EXTENSIONS, JAVASCRIPT_EXTENSIONS } from '../utils/fileDiscovery.js';
import { FORMAT_EXTENSIONS, ANY_CASE_FORMATS } from './formatExtensions.js';
import { isEnvFileName } from '../utils/globLists.js';

/** What the parse step and the format's readers need to know about a format. */
export interface FormatTraits {
  /** No grammar or adapter: the file is read as text (`.source`/`.file` only). */
  textOnly: boolean;
  /** The whole file is SQL (no host language around it). */
  pureSql: boolean;
}

const NO_TRAITS: FormatTraits = { textOnly: false, pureSql: false };

/** The formats with a trait set; every other format has none. */
const FORMAT_TRAITS: Readonly<Partial<Record<Format, FormatTraits>>> = {
  sql: { textOnly: true, pureSql: true },
  markup: { textOnly: true, pureSql: false },
  env: { textOnly: true, pureSql: false },
};

/** Each extension's format, from the one extension table (FORMAT_EXTENSIONS).
 *  Dotenv files are matched by name instead, so `env` is left out. */
const FORMAT_BY_EXTENSION: ReadonlyMap<string, Format> = new Map(
  (Object.entries(FORMAT_EXTENSIONS) as [Format, readonly string[]][])
    .filter(([format]) => format !== 'env' && !ANY_CASE_FORMATS.has(format))
    .flatMap(([format, exts]) => exts.map((ext) => [ext, format] as const)),
);

/** The extensions of formats whose adapter accepts any case, lower-cased. */
const FORMAT_BY_ANY_CASE_EXTENSION: ReadonlyMap<string, Format> = new Map(
  [...ANY_CASE_FORMATS].flatMap((format) => FORMAT_EXTENSIONS[format].map((ext) => [ext.toLowerCase(), format] as const)),
);

/**
 * A format's traits, from the one table that names formats.
 *
 * @param format - The file's format.
 * @returns Its traits; every trait false for a format the table does not list.
 */
export function formatTraits(format: Format): FormatTraits {
  return FORMAT_TRAITS[format] ?? NO_TRAITS;
}

/**
 * The format a path declares, by extension (matches the liveness fixtures).
 *
 * @param path - The file path whose extension determines the format.
 * @returns The `Format` the path declares.
 */
export function formatFor(path: string): Format {
  if (isEnvFileName(path.slice(path.lastIndexOf('/') + 1))) return 'env';
  const ext = path.slice(path.lastIndexOf('.'));
  return FORMAT_BY_EXTENSION.get(ext) ?? FORMAT_BY_ANY_CASE_EXTENSION.get(ext.toLowerCase()) ?? 'typescript';
}

/**
 * The format a path *is*, for coverage: `formatFor` without its `typescript`
 * fallback. `formatFor` maps every extension it has no branch for to
 * `typescript` (the parse path filters unknown extensions before it is asked),
 * so a raw-only file (`.toml`, `.prisma`) would otherwise mark TypeScript
 * "present" and every TypeScript rule would read `clean` over a tree that holds
 * no TypeScript. Here `typescript` is returned only for an extension the
 * TypeScript/JavaScript adapter actually parses; anything else is `null`.
 *
 * @param path - The file path whose extension determines the format.
 * @returns The `Format` the path declares, or `null` when it declares none.
 */
export function coverageFormatFor(path: string): Format | null {
  const format = formatFor(path);
  if (format !== 'typescript') return format;
  const ext = path.slice(path.lastIndexOf('.'));
  return TYPESCRIPT_EXTENSIONS.includes(ext) || JAVASCRIPT_EXTENSIONS.includes(ext) ? format : null;
}
