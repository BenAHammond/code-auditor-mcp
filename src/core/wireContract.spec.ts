/**
 * The contract check over plain wire facts, with no parser involved: the
 * records below are what any language reader would hand the core.
 */
import { describe, it, expect } from 'vitest';
import { checkWireContracts, crossLanguagePairs } from './wireContract.js';
import type { WireSchema, WireSchemaFact, WireSide } from '../facts/wireSchema.js';

type FieldSpec = { name: string; type: string; required?: boolean };

/** One file's fact holding one schema. */
function fact(schema: Partial<WireSchema> & { fields?: FieldSpec[] }, language: string, side: WireSide, file: string): WireSchemaFact {
  const fields = (schema.fields ?? []).map((f) => ({ name: f.name, kind: f.type, declared: f.type, required: f.required ?? true }));
  return {
    file, language, aliases: [], reads: [], sends: [],
    schemas: [{ name: 'User', line: 1, includes: [], ...schema, language, side, file, fields }],
  };
}

const tsInterface = (overrides: { name?: string; fields?: FieldSpec[] } = {}) =>
  fact({ fields: [{ name: 'id', type: 'string' }, { name: 'email', type: 'string' }], ...overrides }, 'typescript', 'client', 'src/models/user.ts');
const goStruct = (overrides: { name?: string; fields?: FieldSpec[] } = {}) =>
  fact({ fields: [{ name: 'id', type: 'string' }, { name: 'username', type: 'string' }], ...overrides }, 'go', 'server', 'internal/models/user.go');

describe('wire contract (cross-language pairs)', () => {
  it('flags missing/extra fields across a TS interface and Go struct', () => {
    const violations = checkWireContracts([tsInterface(), goStruct()]);
    const missing = violations.filter((v) => v.rule === 'missing-field');
    const extra = violations.filter((v) => v.rule === 'extra-field');
    // Go sends `User`: TS requires `email`, which Go never sends, so it is
    // always undefined when read.
    expect(extra.map((v) => v.fieldName)).toEqual(['email']);
    expect(extra[0].message).toMatch(/never sends it, so it is always undefined/);
    // `username` exists only in the Go struct: a reader that leaves it out is fine.
    expect(missing).toEqual([]);
  });

  it('a request body Go reads: a required Go field the client never sends is missing', () => {
    const violations = checkWireContracts([tsInterface({ name: 'CreateUserRequest' }), goStruct({ name: 'CreateUserRequest' })]);
    expect(violations.filter((v) => v.rule === 'missing-field').map((v) => v.fieldName)).toEqual(['username']);
    expect(violations.filter((v) => v.rule === 'missing-field')[0].message).toMatch(/server sees the zero value/);
    // The client sending `email`, which Go ignores, is not a defect.
    expect(violations.filter((v) => v.rule === 'extra-field')).toEqual([]);
  });

  it('emits nothing when a cross-language pair aligns', () => {
    const alignedGo = goStruct({ fields: [{ name: 'id', type: 'string' }, { name: 'email', type: 'string' }] });
    expect(checkWireContracts([tsInterface(), alignedGo])).toHaveLength(0);
  });

  it('emits nothing for a single-language corpus (no cross-language pair)', () => {
    expect(checkWireContracts([tsInterface(), tsInterface({ name: 'Other' })])).toHaveLength(0);
  });

  it('gives the same findings whichever side comes first', () => {
    const key = (v: { rule: string; fieldName: string; file: string }) => `${v.rule}:${v.fieldName}:${v.file}`;
    for (const name of ['User', 'CreateUserRequest']) {
      const forward = checkWireContracts([tsInterface({ name }), goStruct({ name })]).map(key).sort();
      const reverse = checkWireContracts([goStruct({ name }), tsInterface({ name })]).map(key).sort();
      expect(reverse).toEqual(forward);
      expect(forward.length).toBeGreaterThan(0);
    }
  });
});

describe('crossLanguagePairs — counting', () => {
  const shapes = (facts: WireSchemaFact[]) => facts.flatMap((f) => f.schemas.map((s) => ({ ...s, fields: [...s.fields] })));

  it('is zero for a single-language corpus', () => {
    expect(crossLanguagePairs(shapes([tsInterface(), tsInterface({ name: 'Other' })]))).toHaveLength(0);
  });

  it('counts one comparison per additional language in a group', () => {
    // TS (reference) + Go → one comparison; + a third language → two.
    const pyUser = fact({ fields: [{ name: 'id', type: 'string' }, { name: 'username', type: 'string' }] }, 'python', 'client', 'app/user.py');
    expect(crossLanguagePairs(shapes([tsInterface(), goStruct()]))).toHaveLength(1);
    expect(crossLanguagePairs(shapes([tsInterface(), goStruct(), pyUser]))).toHaveLength(2);
  });

  it('is zero when there are no schemas', () => {
    expect(crossLanguagePairs([])).toHaveLength(0);
  });
});

describe('crossLanguagePairs — same name is not enough', () => {
  const schema = (language: string, file: string, names: string[]) => ({
    name: 'Monitor', language, file, line: 1, fields: names.map((name) => ({ name, kind: 'string', declared: 'string', required: true })),
  });

  it('does not compare same-named types that share under half their fields', () => {
    const ui = schema('typescript', 'web/widget.tsx', ['name', 'status', 'uptime', 'data']);
    const row = schema('go', 'db/models.go', ['id', 'name', 'url', 'periodicity', 'active']);
    expect(crossLanguagePairs([ui, row])).toEqual([]);
  });

  it('compares the same-named schema in the other language that shares the most fields', () => {
    const api = schema('typescript', 'web/api.ts', ['id', 'name', 'url', 'active']);
    const unrelated = schema('go', 'checker/job.go', ['jobType', 'retry']);
    const row = schema('go', 'db/models.go', ['id', 'name', 'url', 'periodicity', 'active']);
    expect(crossLanguagePairs([api, unrelated, row])).toEqual([[api, row]]);
  });

  it('pairs an untagged Go struct with its lower-case TS counterpart, and still reports the case mismatch', () => {
    const api = schema('typescript', 'web/api.ts', ['id', 'name', 'url']);
    const row = schema('go', 'db/models.go', ['ID', 'Name', 'URL']);
    expect(crossLanguagePairs([api, row])).toEqual([[api, row]]);
    const asFact = (s: ReturnType<typeof schema>, side: WireSide): WireSchemaFact =>
      ({ file: s.file, language: s.language, aliases: [], reads: [], sends: [], schemas: [{ ...s, side, includes: [] }] });
    const missing = checkWireContracts([asFact(api, 'client'), asFact(row, 'server')]).filter((v) => v.rule === 'missing-field');
    // The finding names the spelling Go sends; TS reads another, always undefined.
    expect(missing.map((v) => v.fieldName).sort()).toEqual(['ID', 'Name', 'URL']);
    expect(missing[0].message).toMatch(/always undefined/);
  });
});
