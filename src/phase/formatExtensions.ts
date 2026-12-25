/**
 * The extensions each format is read from, and the derivation a stage-2
 * visitor uses to serve exactly the formats that supply a fact.
 *
 * A visitor that hand-lists extensions drifts: `schema-code` listed only
 * TypeScript/JavaScript, so Go files never reached it even after Go gained a
 * `schema-usage-candidates` producer, and every schema and cross-domain rule
 * was silent on Go. `extensionsSupplying` makes that a type error instead.
 */
import {
  ENV_EXTENSIONS, GO_EXTENSIONS, JSON_EXTENSIONS, LUA_EXTENSIONS, SQL_EXTENSIONS, STYLE_MARKUP_EXTENSIONS,
} from '../utils/fileDiscovery.js';
import type { SupplyingFormats } from './types.js';
import type { Format } from '../facts/format.js';

/** Formats whose extension matches in any case (the adapter accepts `Addon.LUA`);
 *  every other extension is matched exactly. */
export const ANY_CASE_FORMATS: ReadonlySet<Format> = new Set<Format>(['lua']);

/** One table: format → the extensions `formatFor` maps to it. */
export const FORMAT_EXTENSIONS: { readonly [F in Format]: readonly string[] } = {
  typescript: ['.ts', '.mts', '.cts', '.mjs', '.cjs'],
  tsx: ['.tsx', '.jsx'],
  javascript: ['.js'],
  go: GO_EXTENSIONS,
  lua: LUA_EXTENSIONS,
  toy: ['.toy'],
  css: ['.css'],
  scss: ['.scss'],
  json: JSON_EXTENSIONS,
  sql: SQL_EXTENSIONS,
  markup: STYLE_MARKUP_EXTENSIONS,
  env: ENV_EXTENSIONS,
};

/** `Listed` unchanged when it names every member of `All`; otherwise a type
 *  that names the missing formats, so the call site fails to compile. */
type Exhaustive<All, Listed extends readonly All[]> =
  [Exclude<All, Listed[number]>] extends [never] ? Listed : { readonly missingFormats: Exclude<All, Listed[number]> };

/**
 * The extensions of every format that supplies `fact`. The format list must be
 * exhaustive: when a new language gains a producer for `fact`, this call stops
 * compiling until the visitor is told to read that language too.
 *
 * @param _fact The fact whose supplying formats are listed (type-level only).
 * @param formats Every format that supplies the fact, exhaustively.
 * @returns The file extensions of those formats.
 */
export function extensionsSupplying<K extends keyof SupplyingFormats, const L extends readonly SupplyingFormats[K][]>(
  _fact: K,
  formats: L & Exhaustive<SupplyingFormats[K], L>,
): string[] {
  return (formats as readonly Format[]).flatMap((f) => FORMAT_EXTENSIONS[f]);
}
