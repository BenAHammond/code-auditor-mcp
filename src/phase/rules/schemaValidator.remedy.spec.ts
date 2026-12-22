/**
 * A contract finding must tell the agent which declaration is which and what
 * to change. Paired shapes share a type name, so each side is named by its
 * file; each side's type is quoted as declared; and the rule finding carries
 * the core's suggestion (it once dropped it, leaving every contract finding
 * with no fix).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';
import { wireFacts } from '../../../test/support/wireFacts.js';
import { schemaValidatorRules } from './schemaValidator.js';
import type { Finding } from '../types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const AUDIT_GO = [
  'package model',
  '',
  'type AuditLog struct {',
  '\tID      int64   `json:"id"`',
  '\tAction  string  `json:"action"`',
  '\tDetails *string `json:"details"`',
  '}',
  '',
].join('\n');

const AUDIT_TS = [
  'export interface AuditLog {',
  '  id: number',
  '  action: string',
  '  details: Record<string, unknown> | null',
  '}',
  '',
].join('\n');

/** Run one contract rule, as the phase runs it, over the given files. */
async function run(ruleId: string, files: Record<string, string>): Promise<Finding[]> {
  const rule = schemaValidatorRules.find((r) => r.id === ruleId);
  if (!rule) throw new Error(`${ruleId} is not registered`);
  return rule.analyze({ facts: { 'wire-schemas': wireFacts(files) }, formats: ['go', 'typescript'] as const, thresholds: {} });
}

describe('contract findings name both sides and say what to change', () => {
  it('a kind mismatch names each side by file, quotes each declared type, and carries a fix', async () => {
    const found = await run('schema-field-mismatch', { 'internal/model/audit.go': AUDIT_GO, 'src/audit/types.ts': AUDIT_TS });
    expect(found).toHaveLength(1);
    const [f] = found;
    expect(f.message).toContain('AuditLog (audit.go:3)');
    expect(f.message).toContain('AuditLog (types.ts:1)');
    expect(f.message).toContain('`*string` (a JSON string)');
    expect(f.message).toContain('`Record<string, unknown> | null` (a JSON object)');
    expect(f.suggestion).toBe("Declare 'details' as a JSON string in AuditLog (types.ts:1), or change AuditLog (audit.go:3) if it is the side that is wrong.");
  });

  it('a required field the server never sends names both sides and carries a fix', async () => {
    const ts = AUDIT_TS.replace('  action: string\n', '  action: string\n  INSERTED_AT: string | null\n');
    const found = await run('extra-field', { 'internal/model/audit.go': AUDIT_GO, 'src/audit/types.ts': ts });
    expect(found.map((f) => f.symbol)).toEqual(['INSERTED_AT']);
    expect(found[0].message).toBe("AuditLog (types.ts:1) requires 'INSERTED_AT', but AuditLog (audit.go:3) never sends it, so it is always undefined when read.");
    expect(found[0].suggestion).toContain("Send 'INSERTED_AT' from AuditLog (audit.go:3)");
    expect(found[0].suggestion).toContain('in AuditLog (types.ts:1)');
  });
});
