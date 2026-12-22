/**
 * The Go↔TypeScript JSON contract, judged as the bytes on the wire: each case
 * parses real TS and Go source (in memory), reads its wire facts as the audit
 * does, and runs the contract check. Every exemption has a counter-case
 * that must still fire, so an exemption cannot widen into silence.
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

/** Assert the pair produces no finding. */
async function expectClean(files: Record<string, string>): Promise<void> {
  expect(await findings(files)).toEqual([]);
}

async function findings(files: Record<string, string>): Promise<Array<{ rule: string; field?: string; message: string }>> {
  return checkWireContracts(wireFacts(files)).map((v) => ({ rule: v.rule, field: v.fieldName, message: v.message }));
}

const goStruct = (name: string, body: string) => `package m\n\ntype ${name} struct {\n${body}\n}\n`;

/** Pairs that must produce no finding; each exemption's counter-case is below. */
const CLEAN: Array<[string, Record<string, string>]> = [
  ['a Go time.Time is an RFC 3339 string; a TS string field matches it', {
        'm.go': goStruct('Run', '\tID int64 `json:"id"`\n\tAt time.Time `json:"at"`'),
        'run.ts': 'export interface Run { id: number; at: string }',
  }],
  ['a TS union of string literals is a string', {
        'm.go': goStruct('Job', '\tID int64 `json:"id"`\n\tState string `json:"state"`'),
        'job.ts': "export interface Job { id: number; state: 'queued' | 'done' }",
  }],
  ['named primitives on both sides resolve to the primitive they marshal to', {
        'm.go': 'package m\n\ntype Kind string\n\ntype Job struct {\n\tID int64 `json:"id"`\n\tKind Kind `json:"kind"`\n}\n',
        'job.ts': "// the kinds\nexport type JobKind =\n  | 'a' // first\n  | 'b'\nexport interface Job { id: number; kind: JobKind }",
  }],
  ['an object field compares as an object, whatever each language names its type', {
        'm.go': goStruct('Page', '\tID int64 `json:"id"`\n\tOwner userInfo `json:"owner"`\n\tRows []rowView `json:"rows"`\n\tRaw json.RawMessage `json:"raw"`'),
        'page.ts': 'export interface Page {\n  id: number\n  owner: { name: string }\n  rows: Array<{\n    n: number\n  }>\n  raw: Record<string, unknown>\n}',
  }],
  ['members of an inline object type belong to that type, not the interface', {
        'm.go': goStruct('Report', '\tTotal int `json:"total"`\n\tRecords []record `json:"records"`'),
        'report.ts': 'export interface Report {\n  total: number\n  records: Array<{\n    user_id: number\n    action: string\n  }>\n}',
  }],
  ['fields of an embedded Go struct are on the wire, as encoding/json lifts them', {
        'm.go': 'package m\n\ntype Attribution struct {\n\tRef string `json:"ref"`\n}\n\ntype Event struct {\n\tID int64 `json:"id"`\n\tAttribution\n}\n',
        'event.ts': 'export interface Event { id: number; ref: string }',
  }],
  ['an embedded type the corpus does not define leaves the Go side open: no extra field', {
        'm.go': goStruct('Event', '\tID int64 `json:"id"`\n\tName string `json:"name"`\n\tlib.Audit'),
        'event.ts': 'export interface Event { id: number; name: string; createdBy: string }',
  }],
  ['a response may carry fields the reader leaves out', {
        'm.go': goStruct('User', '\tID int64 `json:"id"`\n\tName string `json:"name"`\n\tActive bool `json:"active"`'),
        'user.ts': 'export interface User { id: number; name: string }',
  }],
  ['an optional TS field Go never sends is already handled by its readers', {
        'm.go': goStruct('User', '\tID int64 `json:"id"`\n\tName string `json:"name"`'),
        'user.ts': 'export interface User { id: number; name: string; nickname?: string }',
  }],
  ['a field Go writes into a hand-built response map is sent, whatever the struct says', {
        'm.go': goStruct('Draft', '\tHar string `json:"har"`\n\tBody string `json:"body"`')
          + '\nfunc draftJSON(d Draft) map[string]any {\n\treturn map[string]any{"har": d.Har, "status": "draft", "body": d.Body}\n}\n',
        'draft.ts': 'export interface Draft { har: string; status: string; body: string }',
  }],
  ['a camelCase view converted from the snake_case response is not a defect', {
        'm.go': goStruct('NoteList', '\tNotes []string `json:"notes"`\n\tSignatureUnknown bool `json:"signature_unknown"`'),
        'notes.ts': 'export interface NoteList { notes: string[]; signatureUnknown: boolean }\n'
          + 'export const toList = (raw: { notes: string[]; signature_unknown?: boolean }): NoteList =>\n'
          + '  ({ notes: raw.notes, signatureUnknown: raw.signature_unknown === true })',
  }],
  ['a hand-built Go map that writes the reader spelling sends that spelling', {
        'm.go': goStruct('Code', '\tRunID string `json:"run_id"`\n\tLabs *string `json:"labs"`')
          + '\nfunc codeJSON(c Code) map[string]any {\n\treturn map[string]any{"RUN_ID": c.RunID, "LABS": c.Labs}\n}\n',
        'code.ts': 'export interface Code { RUN_ID: string; LABS: string | null }',
  }],
  ['a type that mirrors a differently named struct is compared with that struct', {
        'm.go': 'package m\n\n'
          + 'type SessionInfo struct {\n\tID int64 `json:"id"`\n\tCreatedAt string `json:"created_at"`\n\tIsActive bool `json:"is_active"`\n}\n\n'
          + 'type AdminSessionInfo struct {\n\tID int64 `json:"id"`\n\tUserID int64 `json:"user_id"`\n\tUsername string `json:"username"`\n\tTokenID string `json:"token_id"`\n\tCreatedAt string `json:"created_at"`\n\tIsActive bool `json:"is_active"`\n}\n',
        'sessions.ts': 'export interface SessionInfo { id: number; user_id: number; username: string; token_id: string; created_at: string; is_active: boolean }',
  }],
];

it.each(CLEAN)('no finding: %s', async (_title, files) => {
  await expectClean(files);
});

describe('field types as JSON carries them', () => {
  it('counter-case: a string against a number still fires, with both sides named', async () => {
    const f = await findings({
      'm.go': goStruct('Job', '\tID int64 `json:"id"`\n\tCount string `json:"count"`'),
      'job.ts': 'export interface Job { id: number; count: number }',
    });
    expect(f.map((x) => x.rule)).toEqual(['schema-field-mismatch']);
    expect(f[0].message).toContain("'count' is `string` (a JSON string) in Job (m.go:3) but `number` (a JSON number) in Job (job.ts:1)");
  });

  it('counter-case: a TS union mixing a literal and a number is not widened to string', async () => {
    const f = await findings({
      'm.go': goStruct('Job', '\tID int64 `json:"id"`\n\tLevel string `json:"level"`'),
      'job.ts': "export interface Job { id: number; level: 'none' | number }",
    });
    expect(f.map((x) => x.rule)).toEqual(['schema-field-mismatch']);
  });

  it('counter-case: an object against a list still fires', async () => {
    const f = await findings({
      'm.go': goStruct('Page', '\tID int64 `json:"id"`\n\tOwner userInfo `json:"owner"`'),
      'page.ts': 'export interface Page { id: number; owner: string[] }',
    });
    expect(f.map((x) => x.rule)).toEqual(['schema-field-mismatch']);
  });
});

describe('which fields belong to which type', () => {
  it('counter-case: with every embedded type known, a required field Go never sends fires', async () => {
    const f = await findings({
      'm.go': 'package m\n\ntype Audit struct {\n\tAt string `json:"at"`\n}\n\ntype Event struct {\n\tID int64 `json:"id"`\n\tName string `json:"name"`\n\tAudit\n}\n',
      'event.ts': 'export interface Event { id: number; name: string; createdBy: string }',
    });
    expect(f.map((x) => [x.rule, x.field])).toEqual([['extra-field', 'createdBy']]);
    expect(f[0].message).toMatch(/never sends it, so it is always undefined when read/);
  });
});

describe('which way the JSON travels', () => {
  it('a request body: a required Go field the client never sends reaches the server as a zero value', async () => {
    const f = await findings({
      'm.go': goStruct('CreateUserRequest', '\tName string `json:"name"`\n\tRole string `json:"role"`\n\tNote *string `json:"note"`'),
      'user.ts': 'export interface CreateUserRequest { name: string; extra: string }',
    });
    expect(f.map((x) => [x.rule, x.field])).toEqual([['missing-field', 'role']]);
    expect(f[0].message).toMatch(/server sees the zero value/);
  });

});

describe('the same field spelled in another case style', () => {
  it('counter-case: camelCase read straight from a snake_case response is always undefined', async () => {
    const f = await findings({
      'm.go': goStruct('NoteList', '\tNotes []string `json:"notes"`\n\tSignatureUnknown bool `json:"signature_unknown"`'),
      'notes.ts': 'export interface NoteList { notes: string[]; signatureUnknown: boolean }',
    });
    expect(f.map((x) => [x.rule, x.field])).toEqual([['missing-field', 'signature_unknown']]);
    expect(f[0].message).toMatch(/declares 'signatureUnknown' and no typescript code reads 'signature_unknown'.*always undefined/);
  });

  it('an unrelated type declaring the wire spelling is not evidence of a conversion', async () => {
    const f = await findings({
      'm.go': goStruct('Code', '\tID int64 `json:"id"`\n\tLabs *string `json:"labs"`'),
      'code.ts': 'export interface Code { id: number; LABS: string | null }',
      'panel.ts': 'export interface Panel { labs: number }',
    });
    expect(f.map((x) => [x.rule, x.field])).toEqual([['missing-field', 'labs']]);
  });

  it('code that reads the wire spelling from the response is a conversion', async () => {
    await expectClean({
      'm.go': goStruct('Code', '\tID int64 `json:"id"`\n\tLabs *string `json:"labs"`'),
      'code.ts': 'export interface Code { id: number; LABS: string | null }\nexport function toCode(raw: { id: number; labs: string | null }): Code { return { id: raw.id, LABS: raw.labs }; }',
      'panel.ts': 'export interface Panel { labs: number }',
    });
  });

});

describe('pairing by shape, not only by name', () => {
  it('counter-case: with no closer struct, the same-named one is compared and the gap fires', async () => {
    const f = await findings({
      'm.go': goStruct('SessionInfo', '\tID int64 `json:"id"`\n\tCreatedAt string `json:"created_at"`\n\tIsActive bool `json:"is_active"`'),
      'sessions.ts': 'export interface SessionInfo { id: number; user_id: number; created_at: string; is_active: boolean }',
    });
    expect(f.map((x) => [x.rule, x.field])).toEqual([['extra-field', 'user_id']]);
  });
});
