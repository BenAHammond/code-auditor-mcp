/**
 * The one table from a path to its format, by extension: every step that needs
 * a file's format (or its language's registry entry) asks here.
 */

import type { Format } from '../facts/format.js';
import { STYLE_MARKUP_EXTENSIONS, TYPESCRIPT_EXTENSIONS, JAVASCRIPT_EXTENSIONS } from '../utils/fileDiscovery.js';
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
  if (path.endsWith('.tsx') || path.endsWith('.jsx')) return 'tsx';
  if (path.endsWith('.js')) return 'javascript';
  if (path.endsWith('.go')) return 'go';
  // Any case, as the Lua adapter accepts it.
  if (path.toLowerCase().endsWith('.lua')) return 'lua';
  if (path.endsWith('.css')) return 'css';
  if (path.endsWith('.scss')) return 'scss';
  if (path.endsWith('.json')) return 'json';
  if (path.endsWith('.sql')) return 'sql';
  const ext = path.slice(path.lastIndexOf('.'));
  if (STYLE_MARKUP_EXTENSIONS.includes(ext)) return 'markup';
  return 'typescript';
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
