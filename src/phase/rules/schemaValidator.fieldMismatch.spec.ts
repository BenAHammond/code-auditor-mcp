/**
 * `schema-field-mismatch`: field kinds are compared after each language's
 * reader folds its spelling into the shared JSON kind, never by raw type name.
 * A Go `[]User` and a TS `User[]` are one list; a Go `*string` (nullable) and
 * a TS `string` are one string; every Go numeric type is a TS `number`.
 *
 *   - positive: a genuine primitive mismatch (string vs integer) still fires.
 *   - near-miss (container): Go `[]User` vs TS `User[]` are the same list type.
 *   - near-miss (pointer/nullability): Go `*string` vs TS `string` match.
 *   - near-miss (primitive alias): Go `uint64` vs TS `number` match.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';
import { wireFacts } from '../../../test/support/wireFacts.js';
import { checkWireContracts } from '../../core/wireContract.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/**
 * A TS/Go pair sharing a single field `f`, so the only possible finding is
 * `schema-field-mismatch` (or none, when the kinds align).
 */
function typeMismatchRules(tsType: string, goType: string): string[] {
  return checkWireContracts(wireFacts({
    'src/models/thing.ts': `export interface Thing { f: ${tsType} }`,
    'internal/models/thing.go': `package models\n\ntype Thing struct {\n\tF ${goType} \`json:"f"\`\n}\n`,
  })).filter((v) => v.rule === 'schema-field-mismatch').map((v) => v.rule);
}

describe('schema-field-mismatch (structural type normalization)', () => {
  it('positive — a genuine primitive mismatch (string vs integer) fires', () => {
    expect(typeMismatchRules('string', 'int64')).toContain('schema-field-mismatch');
  });

  it('near-miss (container) — Go `[]User` and TS `User[]` are the same list type', () => {
    expect(typeMismatchRules('User[]', '[]User')).not.toContain('schema-field-mismatch');
  });

  it('near-miss (pointer/nullability) — Go `*string` and TS `string` are the same type', () => {
    expect(typeMismatchRules('string', '*string')).not.toContain('schema-field-mismatch');
  });

  it('near-miss (primitive alias) — a numeric Go alias unmapped by the old table matches number', () => {
    expect(typeMismatchRules('number', 'uint64')).not.toContain('schema-field-mismatch');
  });
});
