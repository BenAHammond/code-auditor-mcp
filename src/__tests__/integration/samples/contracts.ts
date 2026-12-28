/**
 * The Go↔TypeScript JSON contract, judged end to end as the bytes on the wire:
 * each case is a Go struct and a TS type in a project of their own, audited
 * for real. Every exemption has a counter-case that must still fire, so an
 * exemption cannot widen into silence. They replace the schemaValidator
 * fieldMismatch, missingField, remedy and source unit specs, and the wireSchemas
 * spec (which Go types are required, and how a json tag names a field).
 */
import type { CaseSample, CaseSamples } from './types.js';

const GO_MOD = 'module contracts\n\ngo 1.22\n';

/** A Go file declaring one struct; its `type` line is line 3. */
const goStruct = (name: string, body: string): string => `package m\n\ntype ${name} struct {\n${body}\n}\n`;

/**
 * A contract pair in its own project: `ts` at web/<tsFile>, `go` at api/<goFile>.
 *
 * @param name - The decision the case pins.
 * @param go - The Go source.
 * @param ts - The TypeScript source.
 * @param more - Count, mentions or extra files.
 * @returns The case.
 */
function pair(name: string, go: string, ts: string, more: { tsFile?: string; goFile?: string; files?: Record<string, string>; count?: number; mentions?: string[] } = {}): CaseSample {
  const { tsFile = 'types.ts', goFile = 'm.go', files = {}, ...rest } = more;
  return { name, path: `web/${tsFile}`, code: ts, files: { [`api/${goFile}`]: go, 'go.mod': GO_MOD, ...files }, ownProject: true, ...rest };
}

/** A Thing pair sharing one field `f`, typed `tsType` and `goType`. */
const thing = (name: string, tsType: string, goType: string, more: { count?: number; mentions?: string[] } = {}): CaseSample =>
  pair(name, goStruct('Thing', `\tF ${goType} \`json:"f"\``), `export interface Thing { f: ${tsType} }\n`, more);

/** A Go struct `name` with `Label` plus `fields`, against a TS type carrying only Label. */
const labelled = (title: string, fields: string, name = 'ThingRequest', more: { count?: number; mentions?: string[] } = {}): CaseSample =>
  pair(title, goStruct(name, `\tLabel string\n${fields}`), `export interface ${name} { Label: string }\n`, more);

const AUDIT_GO = goStruct('AuditLog', '\tID      int64   `json:"id"`\n\tAction  string  `json:"action"`\n\tDetails *string `json:"details"`');
const AUDIT_TS = 'export interface AuditLog {\n  id: number\n  action: string\n  details: Record<string, unknown> | null\n}\n';

const SESSION_GO = goStruct('SessionInfo', '\tID int64 `json:"id"`\n\tCreatedAt string `json:"created_at"`\n\tIsActive bool `json:"is_active"`');
const NOTES_GO = goStruct('NoteList', '\tNotes []string `json:"notes"`\n\tSignatureUnknown bool `json:"signature_unknown"`');
const NOTES_TS = 'export interface NoteList { notes: string[]; signatureUnknown: boolean }\n';
const LABS_GO = goStruct('Code', '\tID int64 `json:"id"`\n\tLabs *string `json:"labs"`');
const LABS_TS = 'export interface Code { id: number; LABS: string | null }\n';
const PANEL = { 'web/panel.ts': 'export interface Panel { labs: number }\n' };

/** Contract cases by rule ID. */
export const CONTRACT_CASES: CaseSamples = {
  'schema-field-mismatch': {
    invalid: [
      thing('a genuine primitive mismatch (string vs integer) fires', 'string', 'int64', { count: 1 }),
      pair('a kind mismatch names each side by file, quotes each declared type, and carries a fix', AUDIT_GO, AUDIT_TS, {
        goFile: 'audit.go', count: 1,
        mentions: ['AuditLog (audit.go:3)', 'AuditLog (types.ts:1)', '`*string` (a JSON string)', '`Record<string, unknown> | null` (a JSON object)',
          "Declare 'details' as a JSON string in AuditLog (types.ts:1), or change AuditLog (audit.go:3) if it is the side that is wrong."],
      }),
      pair('a string against a number fires, with both sides named', goStruct('Job', '\tID int64 `json:"id"`\n\tCount string `json:"count"`'),
        'export interface Job { id: number; count: number }\n', { tsFile: 'job.ts', count: 1,
          mentions: ["'count' is `string` (a JSON string) in Job (m.go:3) but `number` (a JSON number) in Job (job.ts:1)"] }),
      pair('a TS union mixing a literal and a number is not widened to string', goStruct('Job', '\tID int64 `json:"id"`\n\tLevel string `json:"level"`'),
        "export interface Job { id: number; level: 'none' | number }\n", { tsFile: 'job.ts', count: 1 }),
      pair('an object against a list still fires', goStruct('Page', '\tID int64 `json:"id"`\n\tOwner userInfo `json:"owner"`'),
        'export interface Page { id: number; owner: string[] }\n', { tsFile: 'page.ts', count: 1 }),
    ],
    valid: [
      thing('Go []User and TS User[] are the same list type', 'User[]', '[]User'),
      thing('Go *string and TS string are the same type', 'string', '*string'),
      thing('a numeric Go alias (uint64) matches number', 'number', 'uint64'),
      pair('a Go time.Time is an RFC 3339 string; a TS string field matches it', goStruct('Run', '\tID int64 `json:"id"`\n\tAt time.Time `json:"at"`'),
        'export interface Run { id: number; at: string }\n', { tsFile: 'run.ts' }),
      pair('a TS union of string literals is a string', goStruct('Job', '\tID int64 `json:"id"`\n\tState string `json:"state"`'),
        "export interface Job { id: number; state: 'queued' | 'done' }\n", { tsFile: 'job.ts' }),
      pair('named primitives on both sides resolve to the primitive they marshal to',
        'package m\n\ntype Kind string\n\ntype Job struct {\n\tID int64 `json:"id"`\n\tKind Kind `json:"kind"`\n}\n',
        "// the kinds\nexport type JobKind =\n  | 'a' // first\n  | 'b'\nexport interface Job { id: number; kind: JobKind }\n", { tsFile: 'job.ts' }),
      pair('an object field compares as an object, whatever each language names its type',
        goStruct('Page', '\tID int64 `json:"id"`\n\tOwner userInfo `json:"owner"`\n\tRows []rowView `json:"rows"`\n\tRaw json.RawMessage `json:"raw"`'),
        'export interface Page {\n  id: number\n  owner: { name: string }\n  rows: Array<{\n    n: number\n  }>\n  raw: Record<string, unknown>\n}\n', { tsFile: 'page.ts' }),
    ],
  },
  'missing-field': {
    invalid: [
      labelled('a required value-type field the client never sends fires', '\tID int', 'ThingRequest', { count: 1, mentions: ['ID'] }),
      labelled('an exported value-type field is required, exportedness aside', '\tCount int', 'ThingRequest', { count: 1, mentions: ['Count'] }),
      pair('a request body: a required Go field the client never sends reaches the server as a zero value',
        goStruct('CreateUserRequest', '\tName string `json:"name"`\n\tRole string `json:"role"`\n\tNote *string `json:"note"`'),
        'export interface CreateUserRequest { name: string; extra: string }\n', { tsFile: 'user.ts', count: 1, mentions: ["'role'", 'server sees the zero value'] }),
      labelled('struct and array value types are required: time.Time, [4]byte, bool, int64', '\tAt time.Time\n\tIP [4]byte\n\tOn bool\n\tN int64', 'ThingRequest', { count: 4 }),
      labelled('a field with no json tag is sent under its Go name', '\tEmail string `db:"email"`', 'ThingRequest', { count: 1, mentions: ["'Email'"] }),
      labelled('json:"-," is the field literally named "-"', '\tDash string `json:"-,"`', 'ThingRequest', { count: 1, mentions: ["'-'"] }),
      pair('camelCase read straight from a snake_case response is always undefined', NOTES_GO, NOTES_TS, {
        tsFile: 'notes.ts', count: 1, mentions: ["declares 'signatureUnknown' and no typescript code reads 'signature_unknown'", 'always undefined'] }),
      pair('an unrelated type declaring the wire spelling is not evidence of a conversion', LABS_GO, LABS_TS, {
        tsFile: 'code.ts', files: PANEL, count: 1, mentions: ["'labs'"] }),
      pair('a wire name read only in a file that never names the type is not a conversion', LABS_GO, LABS_TS, {
        tsFile: 'code.ts', files: { 'web/rows.ts': 'export const labsOf = (row: { labs: string }): string => row.labs;\n' }, count: 1, mentions: ["'labs'"] }),
    ],
    valid: [
      labelled('a nilable reference field is not required', '\tEmail *string'),
      labelled('every nilable kind is optional: slice, map, chan, func, interface, any, error',
        '\tL []string\n\tM map[string]int\n\tC chan int\n\tF func()\n\tI interface{}\n\tA any\n\tE error'),
      labelled('omitempty makes a value field optional on the wire', '\tEmail string `json:"email,omitempty"`'),
      labelled('an option-only tag keeps the Go name and omitempty', '\tEmail string `json:",omitempty"`'),
      labelled('json:"-" never reaches the wire', '\tHidden string `json:"-"`'),
      labelled('a response Go sends may carry fields the reader leaves out', '\tCount int', 'Thing'),
      labelled('an unexported field never reaches the wire', '\tid int'),
      pair('a camelCase view converted from the snake_case response is not a defect', NOTES_GO,
        NOTES_TS + 'export const toList = (raw: { notes: string[]; signature_unknown?: boolean }): NoteList =>\n  ({ notes: raw.notes, signatureUnknown: raw.signature_unknown === true })\n',
        { tsFile: 'notes.ts' }),
      pair('code that reads the wire spelling from the response is a conversion', LABS_GO,
        LABS_TS + 'export function toCode(raw: { id: number; labs: string | null }): Code { return { id: raw.id, LABS: raw.labs }; }\n',
        { tsFile: 'code.ts', files: PANEL }),
      pair('a conversion in another file that imports the type still counts', LABS_GO, LABS_TS, {
        tsFile: 'code.ts', files: { 'web/convert.ts': "import type { Code } from './code';\nexport const toCode = (raw: { id: number; labs: string | null }): Code => ({ id: raw.id, LABS: raw.labs });\n" } }),
      pair('a JavaScript converter counts, though JavaScript names no types', LABS_GO, LABS_TS, {
        tsFile: 'code.d.ts', files: { 'web/convert.js': 'export const toCode = (raw) => ({ id: raw.id, LABS: raw.labs });\n' } }),
      pair('a hand-built Go map that writes the reader spelling sends that spelling',
        goStruct('Code', '\tRunID string `json:"run_id"`\n\tLabs *string `json:"labs"`') + '\nfunc codeJSON(c Code) map[string]any {\n\treturn map[string]any{"RUN_ID": c.RunID, "LABS": c.Labs}\n}\n',
        'export interface Code { RUN_ID: string; LABS: string | null }\n', { tsFile: 'code.ts' }),
    ],
  },
  'extra-field': {
    invalid: [
      pair('a required field the server never sends names both sides and carries a fix', AUDIT_GO,
        AUDIT_TS.replace('  action: string\n', '  action: string\n  INSERTED_AT: string | null\n'), {
          goFile: 'audit.go', count: 1,
          mentions: ["AuditLog (types.ts:1) requires 'INSERTED_AT', but AuditLog (audit.go:3) never sends it, so it is always undefined when read.",
            "Send 'INSERTED_AT' from AuditLog (audit.go:3)", 'in AuditLog (types.ts:1)'] }),
      pair('with every embedded type known, a required field Go never sends fires',
        'package m\n\ntype Audit struct {\n\tAt string `json:"at"`\n}\n\ntype Event struct {\n\tID int64 `json:"id"`\n\tName string `json:"name"`\n\tAudit\n}\n',
        'export interface Event { id: number; name: string; createdBy: string }\n', { tsFile: 'event.ts', count: 1, mentions: ["'createdBy'", 'never sends it, so it is always undefined when read'] }),
      pair('with no closer struct, the same-named one is compared and the gap fires', SESSION_GO,
        'export interface SessionInfo { id: number; user_id: number; created_at: string; is_active: boolean }\n', { tsFile: 'sessions.ts', count: 1, mentions: ["'user_id'"] }),
    ],
    valid: [
      pair('members of an inline object type belong to that type, not the interface', goStruct('Report', '\tTotal int `json:"total"`\n\tRecords []record `json:"records"`'),
        'export interface Report {\n  total: number\n  records: Array<{\n    user_id: number\n    action: string\n  }>\n}\n', { tsFile: 'report.ts' }),
      pair('fields of an embedded Go struct are on the wire, as encoding/json lifts them',
        'package m\n\ntype Attribution struct {\n\tRef string `json:"ref"`\n}\n\ntype Event struct {\n\tID int64 `json:"id"`\n\tAttribution\n}\n',
        'export interface Event { id: number; ref: string }\n', { tsFile: 'event.ts' }),
      pair('an embedded type the corpus does not define leaves the Go side open', goStruct('Event', '\tID int64 `json:"id"`\n\tName string `json:"name"`\n\tlib.Audit'),
        'export interface Event { id: number; name: string; createdBy: string }\n', { tsFile: 'event.ts' }),
      pair('an optional TS field Go never sends is already handled by its readers', goStruct('User', '\tID int64 `json:"id"`\n\tName string `json:"name"`'),
        'export interface User { id: number; name: string; nickname?: string }\n', { tsFile: 'user.ts' }),
      pair('a field Go writes into a hand-built response map is sent, whatever the struct says',
        goStruct('Draft', '\tHar string `json:"har"`\n\tBody string `json:"body"`') + '\nfunc draftJSON(d Draft) map[string]any {\n\treturn map[string]any{"har": d.Har, "status": "draft", "body": d.Body}\n}\n',
        'export interface Draft { har: string; status: string; body: string }\n', { tsFile: 'draft.ts' }),
      pair('a type that mirrors a differently named struct is compared with that struct',
        SESSION_GO.replace('}\n', '}\n\ntype AdminSessionInfo struct {\n\tID int64 `json:"id"`\n\tUserID int64 `json:"user_id"`\n\tUsername string `json:"username"`\n\tTokenID string `json:"token_id"`\n\tCreatedAt string `json:"created_at"`\n\tIsActive bool `json:"is_active"`\n}\n'),
        'export interface SessionInfo { id: number; user_id: number; username: string; token_id: string; created_at: string; is_active: boolean }\n', { tsFile: 'sessions.ts' }),
    ],
  },
};
