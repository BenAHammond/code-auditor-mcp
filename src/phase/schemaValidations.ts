/**
 * Spec 68 §3.2 — the `schema-validations` corpus processor.
 *
 * The legacy schema Stage-3 reducer called `analyzeJsonSchemas(jsonFiles,
 * readJson, schemaConfig)` over the `.json` file set, where `readJson` parsed a
 * file on demand. This processor re-homes that one call: it builds the file
 * list from the `json-document` fact, re-derives the same `readJson` projection
 * (`null` for a parse error, the literal `null`, or any non-object value), and
 * calls the same `analyzeJsonSchemas` free function. The resulting violations
 * — already `{ rule, file, line:1, column:1, severity, message }` — are
 * projected onto the `SchemaValidationFact` shape, one element per violation.
 *
 * The validation logic is NOT re-homed here: `analyzeJsonSchemas` is already a
 * module-level free function with no analyzer-class or pipeline dependency (it
 * survives §15), so the processor imports it and stays byte-identical by
 * construction. The 17 schema-json rules then filter this fact by rule id.
 *
 * Config: the corpus-processor interface does not thread config (like
 * `mined-conventions`, it reads the shared default), so `DEFAULT_SCHEMA_CONFIG`
 * is the sole source. The §10 config bridge is where a project's
 * `schemaFilePatterns` / `schemaDataPairs` override reach the phase model; this
 * slice keeps the config-free parity the legacy reducer had under its default.
 */

import { analyzeJsonSchemas, type JsonAnchor } from '../analyzers/universal/schema/jsonSchema.js';
import { DEFAULT_SCHEMA_CONFIG } from '../analyzers/universal/schema/config.js';
import type { SchemaAnalyzerConfig } from '../facts/schema.js';
import type { JsonDocumentFact, SchemaValidationFact } from './types.js';
import { jsonPointer } from '../languages/json/JsonAdapter.js';

/** The invalid-json message: where, why, and what to do, including the one
 *  case that is not a typo (a comment in a file whose tool reads strict JSON). */
function invalidJsonMessage(file: string, e: NonNullable<JsonDocumentFact['parseError']>): string {
  const base = file.slice(file.lastIndexOf('/') + 1);
  if (e.reason === 'the file is empty') {
    return `Invalid JSON: ${base} is empty, so every tool that reads it fails. Write the JSON it should hold, or delete it if nothing reads it.`;
  }
  return `Invalid JSON: ${base} does not parse at line ${e.line}, column ${e.column} (${e.reason}). ` +
    `Every tool that reads it will fail the same way. ${invalidJsonFix(e)}`;
}

/** What to change to make the file parse. */
function invalidJsonFix(e: NonNullable<JsonDocumentFact['parseError']>): string {
  if (e.reason === 'the file is empty') return 'Write the JSON the file should hold, or delete it if nothing reads it.';
  return e.jsonc
    ? 'This file allows comments and trailing commas, so the error is something else: a missing comma, quote or bracket.'
    : 'If the error is at a comment or a trailing comma, this file is read as strict JSON, which allows neither: remove it. Otherwise look for a missing comma, quote or bracket.';
}

/**
 * Reduce the `json-document` fact through the legacy validation free functions.
 *
 * @param documents - The parsed JSON documents to validate.
 * @param config - The schema-json config (defaults to {@link DEFAULT_SCHEMA_CONFIG}).
 * @returns One `SchemaValidationFact` per validation violation produced.
 */
export function buildSchemaValidations(
  documents: readonly JsonDocumentFact[],
  config: SchemaAnalyzerConfig = DEFAULT_SCHEMA_CONFIG,
): SchemaValidationFact[] {
  const files = documents.map((d) => d.file);
  const jsonByFile = new Map(documents.map((d) => [d.file, d.json]));

  // The exact `readJson` the legacy reducer built over `context.readSource`:
  // `null` for an absent file, a parse error, the literal `null`, or any
  // non-object value — an array/string/number/boolean document reads back null.
  const readJson = (filePath: string): object | null => {
    const json = jsonByFile.get(filePath) ?? null;
    return json !== null && typeof json === 'object' ? (json as object) : null;
  };

  const result = analyzeJsonSchemas(files, readJson, config);
  // The legacy reader cannot tell a parse error from a valid non-object
  // document (`[1, 2]` read back null and was called invalid). invalid-json is
  // decided here from the parse itself, with where and why it failed.
  const errors = new Map(documents.flatMap((d) => (d.parseError ? [[d.file, d.parseError] as const] : [])));
  const violations = result.violations.filter((v) => v.rule !== 'invalid-json');
  for (const [file, e] of errors) {
    violations.push({
      rule: 'invalid-json', file, line: e.line, column: e.column, severity: 'critical',
      message: invalidJsonMessage(file, e),
      suggestion: invalidJsonFix(e),
    } as (typeof violations)[number]);
  }
  // Each finding at the token it judges: the value, or the key for a member.
  const positionsByFile = new Map(documents.flatMap((d) => (d.positions ? [[d.file, d.positions] as const] : [])));
  const placed = (v: (typeof violations)[number]): { line: number; column: number } | undefined => {
    const at = (v as { jsonAnchor?: JsonAnchor }).jsonAnchor;
    const positions = at ? positionsByFile.get(v.file) : undefined;
    if (!at || !positions) return undefined;
    return (at.part === 'key' ? positions.keys : positions.values)[jsonPointer(at.segs)];
  };
  return violations.map((v) => ({
    rule: v.rule,
    file: v.file,
    line: placed(v)?.line ?? v.line ?? 1,
    column: placed(v)?.column ?? v.column ?? 1,
    severity: v.severity,
    message: v.message,
    suggestion: v.suggestion,
  }));
}
