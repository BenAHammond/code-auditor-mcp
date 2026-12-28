/**
 * The cross-language API contract check, over wire schemas only.
 *
 * Input: every file's {@link WireSchemaFact} (from the language readers).
 * Output: plain findings for three rules: `schema-field-mismatch` (a field is
 * a different JSON kind on each side), `missing-field` (a field one side needs
 * never arrives), `extra-field` (a field one side requires is never sent).
 *
 * Nothing here knows a language. Shapes pair across language labels; the
 * server side's role, json names, kinds and requiredness were all decided by
 * the readers. A pure function of plain data, so a native core can replace it
 * one-for-one.
 */

import type { WireField, WireSchema, WireSchemaFact } from '../facts/wireSchema.js';
import { pushTo } from './collections.js';

/** The three rules this check reports. */
export type ContractRule = 'schema-field-mismatch' | 'missing-field' | 'extra-field';

/** One contract finding. */
export interface ContractFinding {
  readonly rule: ContractRule;
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly suggestion: string;
  readonly fieldName: string;
}

/** A schema with its includes lifted and its aliases resolved. */
export interface ContractShape {
  readonly name: string;
  readonly language: string;
  readonly side: WireSchema['side'];
  readonly file: string;
  readonly line: number;
  readonly fields: WireField[];
  /** Carries fields this corpus cannot see (an include no schema declares). */
  readonly open: boolean;
}

/**
 * Compare every cross-language pair of shapes in the corpus.
 * @param facts Every file's wire facts, in corpus order.
 * @returns The contract findings, all three rules.
 */
export function checkWireContracts(facts: readonly WireSchemaFact[]): ContractFinding[] {
  const shapes = buildShapes(facts);
  const evidence = nameEvidence(facts);
  return crossLanguagePairs(shapes).flatMap(([reference, current]) => compareShapes(reference, current, evidence));
}

// ── Building shapes ──────────────────────────────────────────────────────────

/**
 * Every schema as a comparable shape: includes lifted (recursively, a field
 * declared on the shape itself winning), alias names replaced by the
 * primitive they stand for.
 * @param facts Every file's wire facts.
 * @returns The shapes, in corpus order.
 */
export function buildShapes(facts: readonly WireSchemaFact[]): ContractShape[] {
  const schemas = facts.flatMap((f) => f.schemas);
  const declared = new Map<string, WireSchema>();
  for (const s of schemas) {
    const key = `${s.language}\0${s.name}`;
    if (!declared.has(key)) declared.set(key, s);
  }
  const aliases = new Map<string, Map<string, string>>();
  for (const a of facts.flatMap((f) => f.aliases)) {
    const table = aliases.get(a.language) ?? new Map<string, string>();
    table.set(a.name, a.kind);
    aliases.set(a.language, table);
  }

  const lifted = (schema: WireSchema, seen: ReadonlySet<string>): { fields: WireField[]; open: boolean } => {
    const fields: WireField[] = [];
    let open = false;
    for (const include of schema.includes) {
      const target = declared.get(`${schema.language}\0${include}`);
      if (!target || seen.has(include)) { open = open || !target; continue; }
      fields.push(...target.fields);
      const deeper = lifted(target, new Set([...seen, include]));
      fields.push(...deeper.fields);
      open = open || deeper.open;
    }
    return { fields, open };
  };

  return schemas.map((schema) => {
    const fields = [...schema.fields];
    const extra = lifted(schema, new Set([schema.name]));
    const present = new Set(fields.map((f) => f.name));
    for (const f of extra.fields) if (!present.has(f.name)) { fields.push(f); present.add(f.name); }
    const table = aliases.get(schema.language);
    return {
      name: schema.name,
      language: schema.language,
      side: schema.side,
      file: schema.file,
      line: schema.line,
      fields: table ? fields.map((f) => ({ ...f, kind: resolveAliases(f.kind, table), declared: resolveAliases(f.declared, table) })) : fields,
      open: extra.open,
    };
  });
}

/** Replace each alias name in a kind (a `pkg.Name` qualifier included) with
 *  the primitive it stands for. */
function resolveAliases(kind: string, table: ReadonlyMap<string, string>): string {
  return kind.replace(/\b(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\b/g, (whole, name: string) => table.get(name) ?? whole);
}

/** A file that reads a name, and the type names it refers to (undefined: not collected). */
interface Reader { readonly file: string; readonly refers: ReadonlySet<string> | undefined }

/** Per language, the property names its code reads (and which files read them) and the keys it sends. */
interface NameEvidence {
  /** language → name → the files that read it. */
  readonly reads: ReadonlyMap<string, ReadonlyMap<string, readonly Reader[]>>;
  readonly sends: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Whether code that converts `shape` reads `name`: a read in the file that
 * declares the shape or in a file that names it. A read in a file that never
 * mentions the type reads some other value of the same spelling.
 */
function readFor(evidence: NameEvidence, shape: ContractShape, name: string): boolean {
  return (evidence.reads.get(shape.language)?.get(name) ?? [])
    .some((r) => r.file === shape.file || r.refers === undefined || r.refers.has(shape.name));
}

function nameEvidence(facts: readonly WireSchemaFact[]): NameEvidence {
  const reads = new Map<string, Map<string, Reader[]>>();
  const sends = new Map<string, Set<string>>();
  const add = (table: Map<string, Set<string>>, language: string, names: readonly string[]): void => {
    if (names.length === 0) return;
    const set = table.get(language) ?? new Set<string>();
    for (const n of names) set.add(n);
    table.set(language, set);
  };
  for (const f of facts) {
    const byName = reads.get(f.language) ?? new Map<string, Reader[]>();
    const reader = { file: f.file, refers: f.refers ? new Set(f.refers) : undefined };
    for (const n of f.reads) byName.set(n, [...(byName.get(n) ?? []), reader]);
    reads.set(f.language, byName);
    add(sends, f.language, f.sends);
  }
  return { reads, sends };
}

// ── Pairing ──────────────────────────────────────────────────────────────────

/** Lowercase, separators dropped: `user_info`, `UserInfo` and `userInfo` are one name. */
function fold(name: string): string {
  return name.toLowerCase().replace(/[-_]/g, '');
}

/** Below this share of shared field names, two same-named shapes are not the
 *  same contract: a UI widget's `Monitor` and a database row's `Monitor`
 *  share a name, not a shape. */
export const MIN_SHARED_FIELD_SHARE = 0.5;

/**
 * Shared field names over the smaller side's field count (0 when either is
 * empty), case-insensitive: an untagged `ID` beside `id` is the same contract,
 * and the comparison then reports the spelling.
 * @param a One side.
 * @param b The other side.
 * @returns The share in [0, 1].
 */
export function sharedFieldShare(a: Pick<ContractShape, 'fields'>, b: Pick<ContractShape, 'fields'>): number {
  const smaller = Math.min(a.fields.length, b.fields.length);
  if (smaller === 0) return 0;
  const names = new Set(a.fields.map((f) => f.name.toLowerCase()));
  return b.fields.filter((f) => names.has(f.name.toLowerCase())).length / smaller;
}

/**
 * The pairs to compare. Shapes group by folded name; within a group the first
 * language is the reference, and each other language contributes the shape
 * sharing the most field names with a reference shape, compared only when
 * that share reaches {@link MIN_SHARED_FIELD_SHARE}. A differently named
 * shape that is plainly closer replaces the same-named one.
 * @param shapes Every shape, all languages.
 * @returns The [reference, other-language] pairs.
 */
export function crossLanguagePairs<S extends Pick<ContractShape, 'name' | 'language' | 'fields'>>(shapes: readonly S[]): Array<[S, S]> {
  const groups = new Map<string, S[]>();
  for (const s of shapes) pushTo(groups, fold(s.name), s);
  const pairs: Array<[S, S]> = [];
  for (const group of groups.values()) {
    const byLanguage = new Map<string, S[]>();
    for (const s of group) pushTo(byLanguage, s.language, s);
    if (byLanguage.size < 2) continue;
    const [references, ...others] = [...byLanguage.values()];
    for (const candidates of others) {
      let best: [S, S] | null = null;
      let bestShare = 0;
      for (const ref of references) {
        for (const cur of candidates) {
          const share = sharedFieldShare(ref, cur);
          if (share > bestShare) { best = [ref, cur]; bestShare = share; }
        }
      }
      if (best && bestShare >= MIN_SHARED_FIELD_SHARE) pairs.push(closerCounterpart(best, shapes));
    }
  }
  return pairs;
}

function foldedNames(shape: Pick<ContractShape, 'fields'>): Set<string> {
  return new Set(shape.fields.map((f) => fold(f.name)));
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let shared = 0;
  for (const n of a) if (b.has(n)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

/** A pair this much closer in shape than the same-named one replaces it... */
const CLOSER_MARGIN = 0.15;
/** ...and only when it is itself this close. */
const CLOSER_MIN = 0.6;

/** Replace a same-named pair with a differently named counterpart that
 *  mirrors one side field for field when the same-named one does not. */
function closerCounterpart<S extends Pick<ContractShape, 'language' | 'fields'>>(pair: [S, S], shapes: readonly S[]): [S, S] {
  const [ref, cur] = pair;
  const refNames = foldedNames(ref);
  const curNames = foldedNames(cur);
  let best = pair;
  let bestScore = jaccard(refNames, curNames);
  const floor = bestScore + CLOSER_MARGIN;
  for (const s of shapes) {
    if (s === ref || s === cur) continue;
    if (s.language === cur.language) {
      const j = jaccard(refNames, foldedNames(s));
      if (j >= floor && j >= CLOSER_MIN && j > bestScore) { best = [ref, s]; bestScore = j; }
    } else if (s.language === ref.language) {
      const j = jaccard(foldedNames(s), curNames);
      if (j >= floor && j >= CLOSER_MIN && j > bestScore) { best = [s, cur]; bestScore = j; }
    }
  }
  return best;
}

// ── Comparing one pair ───────────────────────────────────────────────────────

/** A shape named as something the server decodes from the client. */
const REQUEST_NAME = /(Request|Req|Body|Input|Params|Payload|Command|Form)$/;

/** `file.go:12`: where a shape is declared, for messages. */
function where(shape: ContractShape): string {
  return `${shape.file.split('/').pop()}:${shape.line}`;
}

/**
 * A shape as a finding names it: its type name and where it is declared.
 * Paired shapes share a name, so the file is what tells the two sides apart.
 * @param shape The shape.
 * @returns `AuditLog (audit.go:23)`.
 */
function side(shape: ContractShape): string {
  return `${shape.name} (${where(shape)})`;
}

/**
 * The JSON a kind travels as, for the reason a mismatch matters.
 * @param kind A field's kind.
 * @returns `a JSON string`, `a JSON array`, `a JSON object`, ….
 */
function jsonKind(kind: string): string {
  const k = kind.trim();
  if (k.startsWith('list<')) return 'a JSON array';
  if (k === 'string' || k === 'number' || k === 'boolean' || k === 'null') return `a JSON ${k}`;
  if (k === 'any') return 'any JSON value';
  return isObjectKind(k) ? 'a JSON object' : `\`${k}\``;
}

function finding(rule: ContractRule, at: ContractShape, fieldName: string, message: string, suggestion: string): ContractFinding {
  return { rule, file: at.file, line: at.line, fieldName, message, suggestion };
}

/**
 * Compare one pair: spelling pairs first (taken out of the other checks), then
 * missing and extra fields (by direction when one side is the server), then
 * the kinds of the fields both sides declare.
 * @param reference The reference shape.
 * @param current The shape compared against it.
 * @param evidence The names each language reads and sends.
 * @returns The pair's findings.
 */
function compareShapes(reference: ContractShape, current: ContractShape, evidence: NameEvidence): ContractFinding[] {
  const refFields = new Map(reference.fields.map((f) => [f.name, f]));
  const curFields = new Map(current.fields.map((f) => [f.name, f]));
  const server = reference.side === 'server' ? reference : current.side === 'server' ? current : null;
  const out = checkSpellingPairs(refFields, curFields, reference, current, server, evidence);
  if (server) {
    const client = server === reference ? current : reference;
    out.push(...checkDirection(server, client, server === reference ? refFields : curFields, server === reference ? curFields : refFields, evidence));
  } else {
    out.push(...checkMissing(refFields, curFields, reference, current));
    if (!reference.open && !current.open) out.push(...checkExtra(refFields, curFields, reference, current));
  }
  out.push(...checkKinds(refFields, curFields, reference, current));
  return out;
}

/**
 * Missing and extra fields judged by which way the JSON travels. The server
 * reads a request body: a required server field the client never sends
 * arrives as its zero value. The server sends everything else: a field the
 * client requires that the server never sends is always undefined. A reader
 * leaving out fields it does not use, a sender adding fields the server
 * ignores, and an optional field are not defects.
 */
function checkDirection(
  server: ContractShape,
  client: ContractShape,
  serverFields: ReadonlyMap<string, WireField>,
  clientFields: ReadonlyMap<string, WireField>,
  evidence: NameEvidence,
): ContractFinding[] {
  const out: ContractFinding[] = [];
  if (REQUEST_NAME.test(server.name) || REQUEST_NAME.test(client.name)) {
    for (const [name, field] of serverFields) {
      if (!field.required || clientFields.has(name)) continue;
      out.push(finding('missing-field', client, name,
        `${side(server)} reads required '${name}' (${field.declared}), but ${side(client)} does not send it, so the server sees the zero value.`,
        `Add '${name}' to ${side(client)} and set it where the request is built, or make it optional in ${side(server)} (a pointer or \`omitempty\`).`));
    }
    return out;
  }
  if (server.open) return out;
  const sent = evidence.sends.get(server.language);
  for (const [name, field] of clientFields) {
    if (!field.required || serverFields.has(name)) continue;
    // The server writes this name into a hand-built object somewhere, so a
    // response built by hand may send it, whatever the declared shape says.
    if (sent?.has(name)) continue;
    out.push(finding('extra-field', client, name,
      `${side(client)} requires '${name}', but ${side(server)} never sends it, so it is always undefined when read.`,
      `Send '${name}' from ${side(server)} (a field with a json tag), or mark it optional (\`${name}?:\`) in ${side(client)} and handle its absence.`));
  }
  return out;
}

/**
 * Pair fields spelled in different case styles across the two sides, take
 * them out of both maps, and report each pair whose wire spelling the client's
 * code never names: read as sent, the declared spelling is always undefined.
 * A pair whose wire spelling is read where the client type is declared or
 * named is a converted view; a read elsewhere is another value's field.
 */
function checkSpellingPairs(
  refFields: Map<string, WireField>,
  curFields: Map<string, WireField>,
  reference: ContractShape,
  current: ContractShape,
  server: ContractShape | null,
  evidence: NameEvidence,
): ContractFinding[] {
  const out: ContractFinding[] = [];
  const curByFold = new Map<string, string>();
  for (const name of curFields.keys()) if (!refFields.has(name)) curByFold.set(fold(name), name);
  const client = server === reference ? current : reference;
  for (const [refName] of [...refFields]) {
    if (curFields.has(refName)) continue;
    const curName = curByFold.get(fold(refName));
    if (!curName) continue;
    refFields.delete(refName);
    curFields.delete(curName);
    if (!server) continue;
    const wireName = server === reference ? refName : curName;
    const readName = server === reference ? curName : refName;
    // Without names for the client's language there is no evidence of a
    // conversion, so the pair is reported. The server writing the client's
    // spelling as a key means a hand-built response sends it.
    if (readFor(evidence, client, wireName)) continue;
    if (evidence.sends.get(server.language)?.has(readName)) continue;
    out.push(finding('missing-field', client, wireName,
      `${side(server)} sends '${wireName}', but ${side(client)} declares '${readName}' and no ${client.language} code reads '${wireName}'. Read from the response as sent, '${readName}' is always undefined.`,
      `Rename '${readName}' to '${wireName}' in ${side(client)}, or convert the response's keys to '${readName}' where it is read.`));
  }
  return out;
}

/** Required reference fields the current shape does not declare. */
function checkMissing(
  refFields: ReadonlyMap<string, WireField>,
  curFields: ReadonlyMap<string, WireField>,
  reference: ContractShape,
  current: ContractShape,
): ContractFinding[] {
  const out: ContractFinding[] = [];
  for (const [name, field] of refFields) {
    if (!field.required || curFields.has(name)) continue;
    out.push(finding('missing-field', current, name,
      `${side(reference)} always has '${name}' (${field.declared}), but ${side(current)} does not declare it, so code using it cannot see it.`,
      `Add field '${name}' to ${side(current)}, typed as this side's equivalent of \`${field.declared}\`.`));
  }
  return out;
}

/** Current fields the reference shape does not have. */
function checkExtra(
  refFields: ReadonlyMap<string, WireField>,
  curFields: ReadonlyMap<string, WireField>,
  reference: ContractShape,
  current: ContractShape,
): ContractFinding[] {
  const out: ContractFinding[] = [];
  for (const name of curFields.keys()) {
    if (refFields.has(name)) continue;
    out.push(finding('extra-field', current, name,
      `${side(current)} declares '${name}', but ${side(reference)} has no such field, so it is never sent and always undefined when read.`,
      `Remove '${name}' from ${side(current)}, or add it to ${side(reference)} if it should be sent.`));
  }
  return out;
}

/** Fields both shapes declare whose JSON kinds differ. */
function checkKinds(
  refFields: ReadonlyMap<string, WireField>,
  curFields: ReadonlyMap<string, WireField>,
  reference: ContractShape,
  current: ContractShape,
): ContractFinding[] {
  const out: ContractFinding[] = [];
  for (const [name, refField] of refFields) {
    const curField = curFields.get(name);
    if (!curField || wireShapesMatch(refField.kind, curField.kind)) continue;
    out.push(finding('schema-field-mismatch', current, name,
      `'${name}' is \`${refField.declared}\` (${jsonKind(refField.kind)}) in ${side(reference)} but \`${curField.declared}\` (${jsonKind(curField.kind)}) in ${side(current)}, so code using the second treats the value as the wrong kind.`,
      `Declare '${name}' as ${jsonKind(refField.kind)} in ${side(current)}, or change ${side(reference)} if it is the side that is wrong.`));
  }
  return out;
}

// ── Kinds ────────────────────────────────────────────────────────────────────

/** Kinds that are JSON primitives. */
const PRIMITIVE_KINDS = new Set(['string', 'number', 'boolean', 'any', 'null']);

/** A JSON object: an inline object, a map, an intersection of objects, or a
 *  declared type that is not a primitive. Object kinds are not judged by
 *  type name, which differs across languages by convention. */
function isObjectKind(kind: string): boolean {
  const k = kind.trim();
  if (k.startsWith('{') || k.startsWith('map<')) return true;
  if (k.includes('&')) return k.split('&').every((part) => isObjectKind(part));
  return /^[A-Za-z_][\w.]*$/.test(k) && !PRIMITIVE_KINDS.has(k);
}

/**
 * Whether two kinds describe the same JSON: equal, a wildcard on either side,
 * two objects, or lists of matching kinds.
 * @param a One kind.
 * @param b The other.
 * @returns True when the JSON matches.
 */
export function wireShapesMatch(a: string, b: string): boolean {
  if (a === b || a === 'any' || b === 'any') return true;
  const la = a.match(/^list<([\s\S]+)>$/);
  const lb = b.match(/^list<([\s\S]+)>$/);
  if (la && lb) return wireShapesMatch(la[1], lb[1]);
  return isObjectKind(a) && isObjectKind(b);
}
