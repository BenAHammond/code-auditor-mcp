/**
 * The `json-document` fact: one parsed JSON file as plain data, with where each
 * value and key is written.
 */
/**
 * The recursive JSON value universe — exactly what `JSON.parse` can produce.
 * It is a plain-data tree (no functions, no class instances), so it satisfies
 * §4's `Serializable` arm and a parsed JSON document can be a fact. Unlike
 * `Serializable`'s permissive `{ readonly [k: string]: Serializable }` object
 * arm, this union is deliberately exhaustive: it is the value set the JSON
 * grammar admits, so a JSON document never carries a `Date`, `Map`, or other
 * non-JSON value through a fact boundary.
 */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [k: string]: JsonValue };

/**
 * One parsed JSON document, as the `json-document` producer projects it. The
 * producer `JSON.parse`s the file's `.source` and stores the raw value (or
 * `null` on a parse failure) — matching the legacy schema reducer's `readJson`,
 * which returned `null` for a parse error, the literal `null`, and any
 * non-object value alike. The corpus `schema-validations` processor re-applies
 * the `object`-only filter (an array/string/number/boolean document reads back
 * as `null`), so the two paths stay byte-identical on the value the legacy
 * `analyzeJsonSchemas` consumed.
 */
export type JsonDocumentFact = {
  file: string;
  /** The parsed JSON value, or null when the file is invalid or a non-object. */
  json: JsonValue | null;
  /** Where and why the file failed to parse; absent when it parsed (a valid
   *  array or number document has `json` set and no error). */
  parseError?: { reason: string; line: number; column: number; jsonc: boolean };
  /** Where each value and object key is written, by JSON Pointer (1-based),
   *  from the adapter's positioned tree; absent when that strict parse
   *  failed (a JSONC file's comment), so its findings fall back to 1:1. */
  positions?: { values: Record<string, { line: number; column: number }>; keys: Record<string, { line: number; column: number }> };
};
