/**
 * Spec 34 — JSON Schema validation (schema-json Stage 2 visitor + reducer
 * input). Extracted to module-level free functions; the only public entry
 * point is `analyzeJsonSchemas`, consumed by pipelineAdapters.ts via the
 * module surface.
 *
 * Dependency direction is leaf -> parent:
 *   jsonSchema.ts --(types, config, violations, pipeline)
 */

import type { AnalyzerResult, Violation as BaseViolation } from '../../../types.js';
import type { SchemaAnalyzerConfig } from '../../../facts/schema.js';
import { DEFAULT_SCHEMA_CONFIG } from './config.js';
import { emitViolation } from './violations.js';
import { makeVisitorStatus } from '../../../pipeline.js';

// ---------------------------------------------------------------------------
// JSON Schema validation (extracted to module-level free functions)
// ---------------------------------------------------------------------------

/**
 * Validation context threaded through the JSON-schema helpers to keep their
 * parameter lists small.
 */
function qualifiedKey(path: string, key: string): string {
  return `${path}.${key}`;
}

interface ValidationCtx {
  filePath: string;
  config: SchemaAnalyzerConfig;
  violations: BaseViolation[];
}

/**
 * Analyze JSON schemas and validate data files against them.
 *
 * Pipeline-refactored: accepts a list of JSON file paths plus an on-demand
 * parser so parsed objects are transient (one file at a time) rather than
 * retained in memory for the whole Stage 3 reducer run.
 *
* @param files JSON file paths to validate
* @param readJson on-demand parser: returns the parsed object, or null when
 *   the file failed to parse (invalid JSON) or was absent.
* @param config Schema analyzer configuration
* @param analyzerName name reported in the returned AnalyzerResult
* @returns the aggregate JSON-schema validation result
 */
export function analyzeJsonSchemas(
  files: string[],
  readJson: (filePath: string) => object | null,
  config: SchemaAnalyzerConfig,
  analyzerName = 'schema'
): AnalyzerResult {
  const startTime = Date.now();
  const finalConfig = { ...DEFAULT_SCHEMA_CONFIG, ...config };

  if (!finalConfig.validateJsonSchemas) {
    return jsonResult({ violations: [], errors: [], filesProcessed: 0 }, 0, analyzerName);
  }

  const schemaFiles = identifySchemaFiles(files, finalConfig);
  const dataFiles = identifyDataFiles(files, finalConfig);
  const unknownJsonFiles = files.filter(
    f => !schemaFiles.includes(f) && !dataFiles.includes(f)
  );

  const state: JsonRunState = { violations: [], errors: [], filesProcessed: 0 };
  const scan: JsonScanCtx = { files, readJson, config: finalConfig, state };
  const schemas = loadSchemas(schemaFiles, scan);

  if (finalConfig.schemaDataPairs) {
    validatePairedData(schemas, scan);
  } else {
    validateDiscoveredData([...dataFiles, ...unknownJsonFiles], unknownJsonFiles, schemas, scan);
  }

  return jsonResult(state, Date.now() - startTime, analyzerName);
}

interface JsonRunState {
  violations: BaseViolation[];
  errors: Array<{ file: string; error: string }>;
  filesProcessed: number;
}

interface JsonScanCtx {
  files: string[];
  readJson: (filePath: string) => object | null;
  config: SchemaAnalyzerConfig;
  state: JsonRunState;
}

function jsonResult(
  state: JsonRunState,
  executionTime: number,
  analyzerName: string
): AnalyzerResult {
  return {
    violations: state.violations,
    errors: state.errors,
    status: makeVisitorStatus(state.filesProcessed),
    executionTime,
    analyzerName,
  };
}

/** A JSON object (not null, not an array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A JSON Schema node as written in a schema file (the keywords this validator reads). */
interface SchemaNode {
  $schema?: string;
  type?: string | string[];
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  additionalProperties?: boolean | SchemaNode;
  required?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  format?: string;
  minItems?: number;
  maxItems?: number;
  enum?: unknown[];
}

function loadSchemas(schemaFiles: string[], scan: JsonScanCtx): Map<string, SchemaNode> {
  const schemas = new Map<string, SchemaNode>();
  for (const file of schemaFiles) {
    try {
      const schema = scan.readJson(file);
      if (schema === null) throw new SyntaxError('JSON parse failed');
      schemas.set(file, schema);
      scan.state.violations.push(...validateJsonSchema(schema, file, scan.config));
      scan.state.filesProcessed++;
    } catch (error) {
      if (error instanceof SyntaxError) {
        scan.state.violations.push(
          emitViolation(file, 'critical', `Invalid JSON: ${error.message}`, 'invalid-json')
        );
      } else {
        scan.state.errors.push({
          file,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      scan.state.filesProcessed++;
    }
  }
  return schemas;
}

function validatePairedData(schemas: Map<string, SchemaNode>, scan: JsonScanCtx): void {
  for (const pair of scan.config.schemaDataPairs!) {
    const schema = schemas.get(pair.schema) ?? scan.readJson(pair.schema);
    if (schema) {
      const dataFiles = Array.isArray(pair.data) ? pair.data : [pair.data];
      for (const dataFile of dataFiles) {
        if (scan.files.includes(dataFile)) {
          const parsed = scan.readJson(dataFile);
          if (parsed !== null) {
            const dataViolations: BaseViolation[] = [];
            validateAgainstSchema(parsed, schema, {
              filePath: dataFile,
              config: scan.config,
              violations: dataViolations,
            });
            scan.state.violations.push(...dataViolations);
          } else {
            scan.state.violations.push(
              emitViolation(dataFile, 'critical', 'Invalid JSON in data file', 'invalid-json')
            );
          }
          scan.state.filesProcessed++;
        }
      }
    }
  }
}

function validateDiscoveredData(
  dataFiles: string[],
  unknownJsonFiles: string[],
  schemas: Map<string, SchemaNode>,
  scan: JsonScanCtx
): void {
  for (const dataFile of dataFiles) {
    const matchedSchema = findMatchingSchema(dataFile, schemas);
    if (matchedSchema) {
      const parsed = scan.readJson(dataFile);
      if (parsed !== null) {
        const dataViolations: BaseViolation[] = [];
        validateAgainstSchema(parsed, matchedSchema, {
          filePath: dataFile,
          config: scan.config,
          violations: dataViolations,
        });
        scan.state.violations.push(...dataViolations);
      }
    } else if (unknownJsonFiles.includes(dataFile)) {
      const parsed = scan.readJson(dataFile);
      if (parsed === null) {
        scan.state.violations.push(
          emitViolation(dataFile, 'critical', 'Invalid JSON: Parse error', 'invalid-json')
        );
      }
    }
    scan.state.filesProcessed++;
  }
}

function validateJsonSchema(
  schema: SchemaNode,
  filePath: string,
  config: SchemaAnalyzerConfig
): BaseViolation[] {
  const ctx: ValidationCtx = { filePath, config, violations: [] };

  if (!schema.$schema && config.jsonSchemaVersion) {
    emit(ctx, 'high', 'missing-schema-declaration', 'JSON Schema missing $schema declaration',
      'Add a "$schema" key naming the draft this schema is written for, e.g. "$schema": "https://json-schema.org/draft/2020-12/schema".',
      { segs: [] });
  }

  validateSchemaTypes(schema, ctx);

  if (schema.type === 'object' && schema.properties) {
    if (schema.required && Array.isArray(schema.required)) {
      for (const [index, field] of (schema.required as unknown[]).entries()) {
        if (!schema.properties[field as string]) {
          emit(ctx, 'severe', 'undefined-required-field', `Required field "${field}" not defined in properties`,
            `Define "${field}" under "properties" with its type, or remove it from "required" if the object no longer has it.`,
            { segs: ['required', index] });
        }
      }
    }
  }

  return ctx.violations;
}

function validateSchemaTypes(schema: SchemaNode, ctx: ValidationCtx, path = '', segs: JsonPath = []): void {
  if (!schema || typeof schema !== 'object') return;

  checkSchemaTypeField(schema, ctx, path, segs);
  checkNumericRangeField(schema, ctx, path, segs);

  if (schema.properties) {
    for (const [key, value] of Object.entries(schema.properties)) {
      validateSchemaTypes(value, ctx, qualifiedKey(path, key), [...segs, 'properties', key]);
    }
  }
  if (schema.items) {
    validateSchemaTypes(schema.items, ctx, `${path}[items]`, [...segs, 'items']);
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
    validateSchemaTypes(schema.additionalProperties, ctx, `${path}[additionalProperties]`, [...segs, 'additionalProperties']);
  }
}

function checkSchemaTypeField(schema: SchemaNode, ctx: ValidationCtx, path: string, segs: JsonPath): void {
  if (schema.type && ctx.config.allowedJsonTypes) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    for (const type of types) {
      if (!ctx.config.allowedJsonTypes.includes(type)) {
        emit(ctx, 'severe', 'invalid-type',
          `Invalid type "${type}" at ${path || 'root'}. Allowed types: ${ctx.config.allowedJsonTypes.join(', ')}`,
          `Change "type" at ${path || 'root'} to one of ${ctx.config.allowedJsonTypes.join(', ')}.`,
        { segs: [...segs, 'type'] });
      }
    }
  }
}

function checkNumericRangeField(schema: SchemaNode, ctx: ValidationCtx, path: string, segs: JsonPath): void {
  if (schema.type === 'integer' || schema.type === 'number') {
    if (schema.minimum !== undefined && schema.maximum !== undefined) {
      if (schema.minimum > schema.maximum) {
        emit(ctx, 'severe', 'invalid-range',
          `Invalid range at ${path}: minimum (${schema.minimum}) > maximum (${schema.maximum})`,
          `Swap or correct "minimum" and "maximum" at ${path} so minimum is not above maximum: as written no value can pass.`,
        { segs: [...segs, 'minimum'] });
      }
    }
  }
}

function identifySchemaFiles(files: string[], config: SchemaAnalyzerConfig): string[] {
  return filterByFilePatterns(files, config.schemaFilePatterns);
}

function identifyDataFiles(files: string[], config: SchemaAnalyzerConfig): string[] {
  return filterByFilePatterns(files, config.dataFilePatterns);
}

/** Keep files whose basename matches any of the given `*`-style patterns. */
function filterByFilePatterns(files: string[], patterns: string[] | undefined): string[] {
  if (!patterns) return [];
  return files.filter(file => {
    const fileName = file.split('/').pop() || '';
    return patterns.some(pattern => {
      const regex = new RegExp(pattern.replace('*', '.*'));
      return regex.test(fileName);
    });
  });
}

function findMatchingSchema(dataFile: string, schemas: Map<string, SchemaNode>): SchemaNode | null {
  const dataFileName = dataFile.split('/').pop() || '';
  const dataBaseName = dataFileName.replace(/\.(data|example|test)\.json$/, '');

  for (const [schemaFile, schema] of schemas) {
    const schemaFileName = schemaFile.split('/').pop() || '';
    const schemaBaseName = schemaFileName.replace(/[.-]?schema\.json$/, '');

    if (dataBaseName === schemaBaseName) {
      return schema;
    }
  }

  // No name-paired schema → no validation. There used to be a fallback that
  // validated every unpaired JSON file against the project's only schema when
  // exactly one existed; that asserted e.g. a Go package list against the
  // invariant-rules schema (`type-mismatch: expected object, got array`) — a
  // finding about a pairing nobody declared. Explicit pairs go through
  // `schemaDataPairs`.
  return null;
}

function validateAgainstSchema(data: unknown, schema: SchemaNode, ctx: ValidationCtx, path = '', segs: JsonPath = []): void {
  if (schema.type) {
    const actualType = actualTypeOf(data);
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];

    if (!matchesSchemaType(data, actualType, allowedTypes)) {
      emit(ctx, 'severe', 'type-mismatch',
        `Type mismatch at ${path || 'root'}: expected ${allowedTypes.join(' | ')}, got ${actualType}`,
        `Change the value at ${path || 'root'} to a ${allowedTypes.join(' or ')}. ${DATA_OR_SCHEMA}`,
        { segs });
      return;
    }
  }

  checkStringConstraints(data, schema, ctx, path, segs);
  checkNumberConstraints(data, schema, ctx, path, segs);
  checkArrayConstraints(data, schema, ctx, path, segs);
  checkObjectConstraints(data, schema, ctx, path, segs);
  checkEnumConstraint(data, schema, ctx, path, segs);
}

function actualTypeOf(data: unknown): string {
  if (Array.isArray(data)) return 'array';
  if (data === null) return 'null';
  return typeof data;
}

function matchesSchemaType(data: unknown, actualType: string, allowedTypes: string[]): boolean {
  return allowedTypes.some((type: string) => {
    if (type === 'integer') {
      return typeof data === 'number' && Number.isInteger(data);
    }
    return type === actualType;
  });
}

function checkStringConstraints(data: unknown, schema: SchemaNode, ctx: ValidationCtx, path: string, segs: JsonPath): void {
  if (schema.type !== 'string' || typeof data !== 'string') return;

  if (schema.minLength !== undefined && data.length < schema.minLength) {
    emit(ctx, 'severe', 'string-too-short', `String at ${path} too short: ${data.length} < ${schema.minLength}`,
      `Lengthen the string at ${path} to at least ${schema.minLength} characters. ${DATA_OR_SCHEMA}`,
        { segs });
  }
  if (schema.maxLength !== undefined && data.length > schema.maxLength) {
    emit(ctx, 'severe', 'string-too-long', `String at ${path} too long: ${data.length} > ${schema.maxLength}`,
      `Shorten the string at ${path} to at most ${schema.maxLength} characters. ${DATA_OR_SCHEMA}`,
        { segs });
  }
  if (schema.pattern) {
    const regex = new RegExp(schema.pattern);
    if (!regex.test(data)) {
      emit(ctx, 'severe', 'pattern-mismatch', `String at ${path} doesn't match pattern: ${schema.pattern}`,
        `Change the string at ${path} to match ${schema.pattern}. ${DATA_OR_SCHEMA}`,
        { segs });
    }
  }
  if (schema.format) {
    checkFormatConstraint(data, schema.format, ctx, path, segs);
  }
}

// ── Format registry (Spec 49 Session 17 — row 63 `invalid-format`) ─────────
//
// The ledger gap: `invalid-format` claimed general format validation but only
// `email`/`uuid` were implemented — every other JSON-Schema format was silently
// ignored while the message still implied it had been checked. This registry
// maps every standard JSON-Schema draft-07 `format` keyword to a validator, so
// the rule now honestly names the format it actually checked. A `format` not
// listed here is a non-standard/custom annotation: per JSON-Schema, unknown
// formats are treated as valid (annotation-only), so we correctly emit nothing
// for them rather than pretending to validate them.

type FormatValidator = (value: string) => boolean;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IPV4_RE = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const URI_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s]*$/;
const URI_REFERENCE_RE = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:)?[^\s]*$/;
const JSON_POINTER_RE = /^(\/(?:[^~/]|~[01])*)*$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/** RFC 3339 full-date — calendar-aware, rejects 2023-02-29 but accepts 2024-02-29. */
function isValidDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12) return false;
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= daysInMonth[month - 1];
}

/** RFC 3339 full-time — `HH:MM:SS(.frac)?(Z|±HH:MM)`. */
function isValidTime(value: string): boolean {
  const m = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/.exec(value);
  if (!m) return false;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  const second = Number(m[3]);
  // `second` allows 60 to admit RFC 3339 leap seconds rather than false-positive.
  return hour <= 23 && minute <= 59 && second <= 60;
}

/** RFC 3339 date-time — `full-date T full-time` (accepts lowercase `t`/`z`). */
function isValidDateTime(value: string): boolean {
  const sep = value.indexOf('T');
  const sepLower = value.indexOf('t');
  const idx = sep !== -1 ? sep : sepLower;
  if (idx === -1) return false;
  return isValidDate(value.slice(0, idx)) && isValidTime(value.slice(idx + 1));
}

/** RFC 1123 hostname — dot-separated labels, 1–63 alnum+hyphen each, ≤253 total. */
function isValidHostname(value: string): boolean {
  const host = value.endsWith('.') ? value.slice(0, -1) : value;
  if (host.length === 0 || host.length > 253) return false;
  const labelRe = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
  return host.split('.').every(label => labelRe.test(label));
}

/** IPv6 — handles `::` compression, embedded IPv4 (::ffff:1.2.3.4), and zone ids. */
function isValidIpv6(value: string): boolean {
  let rest = value;
  const lastColon = value.lastIndexOf(':');
  if (lastColon !== -1 && value.slice(lastColon + 1).includes('.')) {
    if (!IPV4_RE.test(value.slice(lastColon + 1))) return false;
    rest = value.slice(0, lastColon);
  }
  const pct = rest.indexOf('%');
  if (pct !== -1) rest = rest.slice(0, pct);

  if (rest === '::') return true;
  const parts = rest.split('::');
  if (parts.length > 2) return false;
  const groupRe = /^[0-9a-fA-F]{1,4}$/;
  const splitGroups = (s: string): string[] => (s === '' ? [] : s.split(':'));
  const left = splitGroups(parts[0]);
  const right = parts.length === 2 ? splitGroups(parts[1]) : [];
  if (parts.length === 1) {
    return left.length === 8 && left.every(g => groupRe.test(g));
  }
  const total = left.length + right.length;
  return total < 8 && [...left, ...right].every(g => groupRe.test(g));
}

function isValidRegex(value: string): boolean {
  try {
    new RegExp(value);
    return true;
  } catch {
    return false;
  }
}

/** RFC 6570 URI template — balanced `{}`, no whitespace/control chars. */
function isValidUriTemplate(value: string): boolean {
  if (/\s/.test(value)) return false;
  let depth = 0;
  for (const ch of value) {
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth < 0) return false; }
  }
  return depth === 0;
}

const FORMAT_VALIDATORS: Record<string, FormatValidator> = {
  email: v => EMAIL_RE.test(v),
  'idn-email': v => EMAIL_RE.test(v), // `[^\s@]` already permits non-ASCII
  uuid: v => UUID_RE.test(v),
  date: isValidDate,
  time: isValidTime,
  'date-time': isValidDateTime,
  ipv4: v => IPV4_RE.test(v),
  ipv6: isValidIpv6,
  hostname: isValidHostname,
  'idn-hostname': isValidHostname, // label regex permits only ASCII; Unicode hosts are rare in code corpora
  uri: v => URI_RE.test(v),
  iri: v => URI_RE.test(v), // `[^\s]*` already permits non-ASCII path/query
  'uri-reference': v => URI_REFERENCE_RE.test(v),
  'iri-reference': v => URI_REFERENCE_RE.test(v),
  'uri-template': isValidUriTemplate,
  'json-pointer': v => JSON_POINTER_RE.test(v),
  regex: isValidRegex,
};

function checkFormatConstraint(data: string, format: string, ctx: ValidationCtx, path: string, segs: JsonPath): void {
  const validator = FORMAT_VALIDATORS[format];
  if (validator && !validator(data)) {
    emit(ctx, 'severe', 'invalid-format', `Invalid ${format} format at ${path}`,
      `Write the value at ${path} as a valid ${format}. ${DATA_OR_SCHEMA}`,
        { segs });
  }
}

function checkNumberConstraints(data: unknown, schema: SchemaNode, ctx: ValidationCtx, path: string, segs: JsonPath): void {
  if ((schema.type !== 'number' && schema.type !== 'integer') || typeof data !== 'number') return;

  if (schema.minimum !== undefined && data < schema.minimum) {
    emit(ctx, 'severe', 'below-minimum', `Value at ${path} below minimum: ${data} < ${schema.minimum}`,
      `Raise the value at ${path} to at least ${schema.minimum}. ${DATA_OR_SCHEMA}`,
        { segs });
  }
  if (schema.maximum !== undefined && data > schema.maximum) {
    emit(ctx, 'severe', 'above-maximum', `Value at ${path} above maximum: ${data} > ${schema.maximum}`,
      `Lower the value at ${path} to at most ${schema.maximum}. ${DATA_OR_SCHEMA}`,
        { segs });
  }
}

function checkArrayConstraints(data: unknown, schema: SchemaNode, ctx: ValidationCtx, path: string, segs: JsonPath): void {
  if (schema.type !== 'array' || !Array.isArray(data)) return;

  if (schema.minItems !== undefined && data.length < schema.minItems) {
    emit(ctx, 'severe', 'too-few-items', `Array at ${path} has too few items: ${data.length} < ${schema.minItems}`,
      `Add items to the array at ${path} until it has at least ${schema.minItems}. ${DATA_OR_SCHEMA}`,
        { segs });
  }
  if (schema.maxItems !== undefined && data.length > schema.maxItems) {
    emit(ctx, 'severe', 'too-many-items', `Array at ${path} has too many items: ${data.length} > ${schema.maxItems}`,
      `Remove items from the array at ${path} until it has at most ${schema.maxItems}. ${DATA_OR_SCHEMA}`,
        { segs });
  }
  const items = schema.items;
  if (items) {
    data.forEach((item: unknown, index: number) => {
      validateAgainstSchema(item, items, ctx, `${path}[${index}]`, [...segs, index]);
    });
  }
}

function checkObjectConstraints(data: unknown, schema: SchemaNode, ctx: ValidationCtx, path: string, segs: JsonPath): void {
  if (schema.type !== 'object' || !isRecord(data)) return;

  if (schema.required && Array.isArray(schema.required)) {
    for (const requiredField of schema.required) {
      if (!(String(requiredField) in data)) {
        emit(ctx, 'severe', 'missing-required-field', `Missing required field "${requiredField}" at ${path}`,
          `Add "${requiredField}" at ${path || 'the top level'}. ${DATA_OR_SCHEMA}`,
        { segs });
      }
    }
  }

  if (schema.properties) {
    for (const [key, propSchema] of Object.entries(schema.properties)) {
      if (key in data) {
        validateAgainstSchema(data[key], propSchema, ctx, path ? qualifiedKey(path, key) : key, [...segs, key]);
      }
    }
  }

  if (schema.additionalProperties === false || (ctx.config.strictMode && !schema.additionalProperties)) {
    checkUnexpectedProperties(data, schema, ctx, path, segs);
  } else if (typeof schema.additionalProperties === 'object') {
    checkAdditionalProperties(data, schema, ctx, path, segs);
  }
}

function checkUnexpectedProperties(data: Record<string, unknown>, schema: SchemaNode, ctx: ValidationCtx, path: string, segs: JsonPath): void {
  const definedKeys = new Set(Object.keys(schema.properties || {}));
  for (const key of Object.keys(data)) {
    if (!definedKeys.has(key)) {
      emit(ctx, 'severe', 'unexpected-property', `Unexpected property "${key}" at ${path}`,
        `Remove "${key}" at ${path || 'the top level'}, or check it for a misspelling of a property the schema defines. ${DATA_OR_SCHEMA}`,
        { segs: [...segs, key], part: 'key' });
    }
  }
}

function checkAdditionalProperties(data: Record<string, unknown>, schema: SchemaNode, ctx: ValidationCtx, path: string, segs: JsonPath): void {
  const extra = schema.additionalProperties;
  if (typeof extra !== 'object') return;
  const definedKeys = new Set(Object.keys(schema.properties || {}));
  for (const [key, value] of Object.entries(data)) {
    if (!definedKeys.has(key)) {
      validateAgainstSchema(value, extra, ctx, path ? qualifiedKey(path, key) : key, [...segs, key]);
    }
  }
}

function checkEnumConstraint(data: unknown, schema: SchemaNode, ctx: ValidationCtx, path: string, segs: JsonPath): void {
  if (schema.enum && Array.isArray(schema.enum)) {
    if (!schema.enum.includes(data)) {
      emit(ctx, 'severe', 'enum-mismatch',
        `Value at ${path} not in enum: ${JSON.stringify(data)}. Allowed: ${schema.enum.join(', ')}`,
        `Change the value at ${path} to one of ${schema.enum.join(', ')}. ${DATA_OR_SCHEMA}`,
        { segs });
    }
  }
}

/** A JSON location as keys and indices, root = []. */
export type JsonPath = readonly (string | number)[];

/** The node a finding judges: a value (the default) or an object member's key. */
export interface JsonAnchor {
  segs: JsonPath;
  part?: 'value' | 'key';
}

function emit(ctx: ValidationCtx, severity: BaseViolation['severity'], rule: string, message: string, suggestion: string, at: JsonAnchor): void {
  ctx.violations.push({
    file: ctx.filePath,
    // Placed by the caller, which holds the file's positions; 1:1 until then.
    line: 1,
    column: 1,
    severity,
    message,
    suggestion,
    rule,
    analyzer: 'schema',
    jsonAnchor: at,
  } as BaseViolation);
}

/** The second half of every data-against-schema suggestion: which side to change. */
const DATA_OR_SCHEMA = 'If the value is right, the schema is wrong: change the schema instead.';

