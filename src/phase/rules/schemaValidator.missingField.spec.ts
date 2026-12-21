/**
 * `missing-field`: Go requiredness is "a non-nilable value type, not
 * `omitempty`", decided by the Go reader, never exportedness.
 *
 *   - positive: a required value-type field (`ID int`) the client never sends fires.
 *   - near-miss: a nilable reference field (`Email *string`) does NOT fire.
 *   - inverse near-miss: an exported value-type field (`Count int`) DOES fire.
 *   - a response Go sends may carry fields the reader leaves out.
 *   - an unexported field never reaches the wire.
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

/** Field names that `missing-field` reports for a Go/TS pair. Requiredness
 *  matters where Go reads the JSON, so the pair is a request body by default.
 *  Both sides carry `Label`, so the pair is one contract. */
function missingFields(goFields: Array<{ name: string; type: string }>, name = 'ThingRequest'): string[] {
  const body = [{ name: 'Label', type: 'string' }, ...goFields].map((f) => `\t${f.name} ${f.type}`).join('\n');
  return checkWireContracts(wireFacts({
    [`internal/${name.toLowerCase()}.go`]: `package internal\n\ntype ${name} struct {\n${body}\n}\n`,
    [`src/${name.toLowerCase()}.ts`]: `export interface ${name} { Label: string }`,
  })).filter((v) => v.rule === 'missing-field').map((v) => v.fieldName);
}

describe('missing-field (Go required = non-nilable value type)', () => {
  it('positive — a required value-type field absent from the other language fires', () => {
    expect(missingFields([{ name: 'ID', type: 'int' }])).toContain('ID');
  });

  it('near-miss — a nilable reference field absent does NOT fire (not required)', () => {
    expect(missingFields([{ name: 'Email', type: '*string' }])).not.toContain('Email');
  });

  it('inverse near-miss — an exported value-type field absent DOES fire (is required)', () => {
    expect(missingFields([{ name: 'Count', type: 'int' }])).toContain('Count');
  });

  it('a response Go sends may carry fields the reader leaves out: no finding', () => {
    // TS cannot read an undeclared field, so a reader that lists only what it
    // uses is not a defect; only a request body loses a required field.
    expect(missingFields([{ name: 'Count', type: 'int' }], 'Thing')).toEqual([]);
  });

  it('an unexported field never reaches the wire, so its absence does not fire', () => {
    // encoding/json marshals exported fields only; the client cannot have `id`.
    expect(missingFields([{ name: 'id', type: 'int' }])).not.toContain('id');
  });
});
