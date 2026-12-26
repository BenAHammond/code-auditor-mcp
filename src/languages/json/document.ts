/**
 * Spec 68 §3.2 — the `json-document` producer.
 *
 * A `.json` file is parsed like any other format (Amendment 1): the
 * `JsonAdapter` produces a position-preserving value tree. The fact carries
 * the parsed value as plain data (`JSON.parse`, or the JSONC reader for a
 * tool's own JSONC files) — so the corpus `schema-validations` processor can
 * hand it to the validation functions without a tree crossing the phase
 * boundary — and, read from the adapter's tree, where each value and key is
 * written, so a finding is anchored at the token it judges.
 */
import type { JsonDocumentFact, JsonValue } from '../../facts/jsonDocument.js';
import type { AST } from '../types.js';
import { isJsoncFile, parseJsonText } from '../../utils/jsonc.js';
import { jsonPositions } from './JsonAdapter.js';

/**
 * Parse one `.json` file into its `json-document` fact (one element).
 *
 * @param file - The parsed JSON file whose source is parsed.
 * @returns A single-element fact holding the `JSON.parse` value (or `null`).
 */
export function extractJsonDocument(file: { readonly file: string; readonly source: string; readonly ast?: AST }): JsonDocumentFact[] {
  // tsconfig.json and friends are JSONC by their tool's own definition: a
  // comment there is legal, not a parse error.
  const jsonc = isJsoncFile(file.file);
  const parsed = parseJsonText(file.source, jsonc);
  // The adapter's strict parse failing (a JSONC comment) leaves no positions.
  const positions = file.ast && file.ast.errors.length === 0 ? jsonPositions(file.ast.root) : undefined;
  if ('value' in parsed) return [{ file: file.file, json: parsed.value as JsonValue, ...(positions ? { positions } : {}) }];
  return [{ file: file.file, json: null, parseError: { ...parsed.error, jsonc } }];
}
