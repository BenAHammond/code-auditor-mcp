import { describe, it, expect } from 'vitest';
import { SchemaValidator, countCrossLanguagePairs, isGoValueType, goJsonWireField, crossLanguagePairs } from './SchemaValidator.js';
import type { SchemaDefinition } from './SchemaValidator.js';

function tsInterface(overrides: Partial<SchemaDefinition> = {}): SchemaDefinition {
  return {
    id: 'ts:User',
    name: 'User',
    type: 'typescript-interface',
    language: 'typescript',
    file: 'src/models/user.ts',
    line: 1,
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'email', type: 'string', required: true },
    ],
    ...overrides,
  };
}

function goStruct(overrides: Partial<SchemaDefinition> = {}): SchemaDefinition {
  return {
    id: 'go:User',
    name: 'User',
    type: 'go-struct',
    language: 'go',
    file: 'internal/models/user.go',
    line: 1,
    fields: [
      { name: 'id', type: 'string', required: true },
      { name: 'username', type: 'string', required: true },
    ],
    ...overrides,
  };
}

describe('SchemaValidator (cross-language pairs)', () => {
  it('flags missing/extra fields across a TS interface and Go struct', async () => {
    const validator = new SchemaValidator();
    const violations = await validator.validateSchemas([tsInterface(), goStruct()]);

    const missing = violations.filter(v => v.rule === 'missing-field');
    const extra = violations.filter(v => v.rule === 'extra-field');

    // Go sends `User`: TS requires `email`, which Go never sends, so it is
    // always undefined when read.
    expect(extra.map(v => v.fieldName)).toEqual(['email']);
    expect(extra[0].message).toMatch(/never sends it, so it is always undefined/);
    // `username` exists only in the Go struct: a reader that leaves it out is fine.
    expect(missing).toEqual([]);
  });

  it('a request body Go reads: a required Go field the client never sends is missing', async () => {
    const violations = await new SchemaValidator().validateSchemas([
      tsInterface({ name: 'CreateUserRequest' }),
      goStruct({ name: 'CreateUserRequest' }),
    ]);
    expect(violations.filter(v => v.rule === 'missing-field').map(v => v.fieldName)).toEqual(['username']);
    expect(violations.filter(v => v.rule === 'missing-field')[0].message).toMatch(/server sees the zero value/);
    // The client sending `email`, which Go ignores, is not a defect.
    expect(violations.filter(v => v.rule === 'extra-field')).toEqual([]);
  });

  it('emits nothing when a cross-language pair aligns', async () => {
    const validator = new SchemaValidator();
    const alignedGo = goStruct({
      fields: [
        { name: 'id', type: 'string', required: true },
        { name: 'email', type: 'string', required: true },
      ],
    });

    const violations = await validator.validateSchemas([tsInterface(), alignedGo]);
    expect(violations).toHaveLength(0);
  });

  it('emits nothing for a single-language corpus (no cross-language pair)', async () => {
    const validator = new SchemaValidator();
    const otherTs = tsInterface({ id: 'ts:Other', name: 'Other' });

    const violations = await validator.validateSchemas([tsInterface(), otherTs]);
    expect(violations).toHaveLength(0);
  });
});

describe('isGoValueType — required = non-nilable value type (pointer-vs-value, not exportedness)', () => {
  it('treats value types as required', () => {
    expect(isGoValueType('string')).toBe(true);
    expect(isGoValueType('int64')).toBe(true);
    expect(isGoValueType('bool')).toBe(true);
    expect(isGoValueType('time.Time')).toBe(true);
    expect(isGoValueType('[4]byte')).toBe(true);
  });

  it('treats nilable reference types as optional', () => {
    expect(isGoValueType('*string')).toBe(false);
    expect(isGoValueType('[]string')).toBe(false);
    expect(isGoValueType('map[string]int')).toBe(false);
    expect(isGoValueType('chan int')).toBe(false);
    expect(isGoValueType('func()')).toBe(false);
    expect(isGoValueType('interface{}')).toBe(false);
    expect(isGoValueType('any')).toBe(false);
    expect(isGoValueType('error')).toBe(false);
  });

  it('treats an absent type as optional (unknown, cannot prove presence)', () => {
    expect(isGoValueType(undefined)).toBe(false);
    expect(isGoValueType('')).toBe(false);
  });
});

describe('countCrossLanguagePairs', () => {
  it('is zero for a single-language corpus', () => {
    expect(countCrossLanguagePairs([tsInterface(), tsInterface({ id: 'ts:Other', name: 'Other' })])).toBe(0);
  });

  it('counts one comparison per additional language in a group', () => {
    // TS (reference) + Go → one comparison; + Python → two.
    const pyUser = goStruct({ id: 'py:User', language: 'python', type: 'json-schema' });
    expect(countCrossLanguagePairs([tsInterface(), goStruct()])).toBe(1);
    expect(countCrossLanguagePairs([tsInterface(), goStruct(), pyUser])).toBe(2);
  });

  it('is zero when there are no schemas', () => {
    expect(countCrossLanguagePairs([])).toBe(0);
  });
});

describe('goJsonWireField — a Go field as encoding/json names it', () => {
  it('uses the json tag name', () => {
    expect(goJsonWireField('ID', '`json:"id"`')).toEqual({ name: 'id', omitEmpty: false });
  });
  it('omitempty makes the field optional on the wire', () => {
    expect(goJsonWireField('Email', '`json:"email,omitempty"`')).toEqual({ name: 'email', omitEmpty: true });
  });
  it('an option-only tag keeps the Go name', () => {
    expect(goJsonWireField('Email', '`json:",omitempty"`')).toEqual({ name: 'Email', omitEmpty: true });
  });
  it('no json tag: the Go field name', () => {
    expect(goJsonWireField('Email', '`db:"email"`')).toEqual({ name: 'Email', omitEmpty: false });
  });
  it('json:"-" and unexported fields never reach the wire', () => {
    expect(goJsonWireField('Secret', '`json:"-"`')).toBeNull();
    expect(goJsonWireField('internal', undefined)).toBeNull();
  });
  it('json:"-," is the field literally named "-"', () => {
    expect(goJsonWireField('Dash', '`json:"-,"`')).toEqual({ name: '-', omitEmpty: false });
  });
});

describe('crossLanguagePairs — same name is not enough', () => {
  const schema = (language: string, file: string, names: string[]) => ({
    id: `${language}:${file}`, name: 'Monitor', type: language === 'go' ? 'go-struct' : 'typescript-interface',
    language, file, line: 1, fields: names.map((name) => ({ name, type: 'string', required: true })),
  }) as never;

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

  it('pairs an untagged Go struct with its lower-case TS counterpart, and still reports the case mismatch', async () => {
    const api = schema('typescript', 'web/api.ts', ['id', 'name', 'url']);
    const row = schema('go', 'db/models.go', ['ID', 'Name', 'URL']);
    expect(crossLanguagePairs([api, row])).toEqual([[api, row]]);
    const violations = await new SchemaValidator().validateSchemas([api, row]);
    const missing = violations.filter((v) => v.rule === 'missing-field');
    // The finding names the spelling Go sends; TS reads another, always undefined.
    expect(missing.map((v) => v.fieldName).sort()).toEqual(['ID', 'Name', 'URL']);
    expect(missing[0].message).toMatch(/always undefined/);
  });
});
