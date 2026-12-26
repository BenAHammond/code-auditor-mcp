/**
 * Schema analyzer configuration + single-source SQL-context constants.
 *
 * Spec 33 item 15 — split out of UniversalSchemaAnalyzer.ts so the constants
 * and default config are importable without pulling in the whole analyzer.
 */

import type { SchemaAnalyzerConfig } from '../../../facts/schema.js';

import { SQL_READER } from '../../../languages/index.js';
import { DEFAULT_MAX_QUERIES_PER_FUNCTION } from '../../../core/queryLimits.js';

/** The SQL questions this module asks, from the shared SQL reader. */
const { SQL_TAG_NAMES, DB_BINDING_NAMES, DB_WRAPPER_NAMES } = SQL_READER;
export { SQL_TAG_NAMES, DB_BINDING_NAMES, DB_WRAPPER_NAMES };

/** The schema analyzer's defaults, used for every option a config leaves unset. */
export const DEFAULT_SCHEMA_CONFIG: SchemaAnalyzerConfig = {
  enableTableUsageTracking: true,
  checkMissingReferences: true,
  checkNamingConventions: true,
  validateQueryPatterns: true,
  reportUnresolvedQueries: true,
  maxQueriesPerFunction: DEFAULT_MAX_QUERIES_PER_FUNCTION,
  requiredSchemas: [],
  schemas: [],
  validateJsonSchemas: true,
  jsonSchemaVersion: 'draft-07',
  allowedJsonTypes: ['string', 'number', 'integer', 'boolean', 'array', 'object', 'null'],
  schemaFilePatterns: ['*.schema.json', '*-schema.json'],
  dataFilePatterns: ['*.data.json', '*.example.json'],
  strictMode: false,
  // Spec-17 R2 defaults
  sqlTagNames: [...SQL_TAG_NAMES],
  dbBindingNames: [...DB_BINDING_NAMES],
  dbWrapperNames: [...DB_WRAPPER_NAMES],
  fileGateGlobs: ['**/*.sql', '**/migrations/**'],
  schemaFiles: [],
  tableSources: [],
};

/**
 * Escape regex special characters in a string.
 */
export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
