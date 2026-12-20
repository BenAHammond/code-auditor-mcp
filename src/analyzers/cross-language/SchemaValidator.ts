/**
 * Cross-Language Schema Validator
 * Validates schema consistency across language boundaries
 */

import { CrossLanguageEntity } from '../../types/crossLanguage.js';
import { Violation } from '../../types.js';

export interface SchemaDefinition {
  id: string;
  name: string;
  type: 'protobuf' | 'graphql' | 'json-schema' | 'openapi' | 'typescript-interface' | 'go-struct';
  language: string;
  file: string;
  line: number;
  fields: SchemaField[];
  /** True when some fields could not be read (a Go struct embeds a type the
   *  corpus does not define), so a field absent here may still be sent. */
  open?: boolean;
  version?: string;
  deprecated?: boolean;
}

export interface SchemaField {
  name: string;
  type: string;
  required: boolean;
  description?: string;
  constraints?: FieldConstraints;
  deprecated?: boolean;
}

export interface FieldConstraints {
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  enum?: string[];
}

export interface SchemaViolation extends Violation {
  rule: 'schema-field-mismatch' | 'missing-field' | 'extra-field';
  violationType: 'schema-field-mismatch' | 'missing-field' | 'extra-field';
  schemas: SchemaDefinition[];
  fieldName?: string;
  expectedType?: string;
  actualType?: string;
  suggestion: string;
}

export interface SchemaValidationOptions {
  allowAdditionalFields?: boolean;
  checkDeprecated?: boolean;
  versionTolerance?: 'strict' | 'minor' | 'major';
  ignoreOptionalFields?: boolean;
}

/**
 * A single field compared across two language implementations of a schema.
 * Bundles the field name, the reference/current field definitions, and the
 * two schema definitions so the comparison helpers take one context object
 * rather than five positional arguments.
 */
interface FieldComparison {
  fieldName: string;
  refField: SchemaField;
  curField: SchemaField;
  reference: SchemaDefinition;
  current: SchemaDefinition;
}

/**
 * Schema validator.
 */
export class SchemaValidator {
  private options: SchemaValidationOptions;

  /**
   * Constructor.
   * @param options
   */
  constructor(options: SchemaValidationOptions = {}) {
    this.options = {
      allowAdditionalFields: false,
      checkDeprecated: true,
      versionTolerance: 'minor',
      ignoreOptionalFields: false,
      ...options
    };
  }

  /**
   * Validate schema consistency across multiple languages
   * @param schemas
   * @returns
   */
  /** Property names each language's code declares or reads, from
   *  {@link extractPropertyNames}; empty when the caller supplies none. */
  private propertyNames = new Map<string, Set<string>>();

  /** Supply the property names a language's code names, for spelling pairs.
   *  @param names Per language, every property name its code declares or reads. */
  withPropertyNames(names: Map<string, Set<string>>): this {
    this.propertyNames = names;
    return this;
  }

  /**
   * Compare every cross-language pair of schemas.
   * @param schemas Every extracted schema, all languages.
   * @returns The violations of all three schema rules.
   */
  async validateSchemas(schemas: SchemaDefinition[]): Promise<SchemaViolation[]> {
    const violations: SchemaViolation[] = [];

    // Cross-language comparison only. Group schemas by normalized name, then
    // compare one representative per language against the reference language.
    // Same-language duplicates (e.g. two TypeScript interfaces sharing a name
    // in different modules) are not a cross-language contract and are out of
    // scope; per-schema naming/deprecation hygiene is owned by the conventions
    // analyzer, not this validator.
    for (const [reference, current] of crossLanguagePairs(schemas)) {
      violations.push(...await this.compareSchemas(reference, current));
    }

    return violations;
  }

  /**
   * Compare two schemas for compatibility
   */
  private async compareSchemas(
    reference: SchemaDefinition,
    current: SchemaDefinition
  ): Promise<SchemaViolation[]> {
    const violations: SchemaViolation[] = [];

    // Create field maps for easier comparison
    const refFields = new Map(reference.fields.map(f => [f.name, f]));
    const curFields = new Map(current.fields.map(f => [f.name, f]));

    // Spelling pairs: the same field in another case style on each side
    // (`signature_unknown` / `signatureUnknown`). Taken out of the missing and
    // extra checks; reported only when no code reads the wire spelling.
    violations.push(...this.checkSpellingPairs(refFields, curFields, reference, current));

    const go = reference.language === 'go' ? reference : current.language === 'go' ? current : null;
    if (go) {
      violations.push(...this.checkWireDirection(go, go === reference ? current : reference, go === reference ? refFields : curFields, go === reference ? curFields : refFields));
    } else {
      violations.push(...this.checkMissingFields(refFields, curFields, reference, current));
      if (!reference.open && !current.open) {
        violations.push(...this.checkExtraFields(refFields, curFields, reference, current));
      }
    }
    violations.push(...this.checkFieldTypes(refFields, curFields, reference, current));

    return violations;
  }

  /**
   * Missing and extra fields between a Go struct and its counterpart, judged by
   * which way the JSON travels. Go reads a request body: a required Go field
   * the other side never sends arrives as its zero value. Go sends everything
   * else: a field the reader requires that Go never sends is always undefined.
   * A reader that leaves out fields it does not use, a sender that adds fields
   * Go ignores, and an optional declared field are not defects.
   */
  private checkWireDirection(
    go: SchemaDefinition,
    other: SchemaDefinition,
    goFields: Map<string, SchemaField>,
    otherFields: Map<string, SchemaField>,
  ): SchemaViolation[] {
    const violations: SchemaViolation[] = [];
    const base = { file: other.file, line: other.line, severity: 'severe' as const, schemas: [go, other], analyzer: 'schema-validator', category: 'cross-language-schema' };
    if (goReadsSchema(go, other)) {
      for (const [name, field] of goFields) {
        if (!field.required || otherFields.has(name)) continue;
        violations.push({
          ...base,
          rule: 'missing-field', violationType: 'missing-field', fieldName: name,
          message: `${go.name} (${where(go)}) reads required '${name}' (${field.type}), but ${other.name} does not send it, so the server sees the zero value.`,
          suggestion: `Add '${name}' to ${other.name} and set it where the request is built, or make it optional in ${go.name} (a pointer or \`omitempty\`).`,
        });
      }
      return violations;
    }
    if (go.open) return violations;
    const goMapKeys = this.propertyNames.get('go');
    for (const [name, field] of otherFields) {
      if (!field.required || goFields.has(name)) continue;
      // Go writes this name into a map somewhere: a hand-built response
      // (`map[string]any{"status": …}`) may send it, whatever the struct says.
      if (goMapKeys?.has(name)) continue;
      violations.push({
        ...base,
        rule: 'extra-field', violationType: 'extra-field', fieldName: name,
        message: `${other.name} requires '${name}', but ${go.name} (${where(go)}) never sends it, so it is always undefined when read.`,
        suggestion: `Send '${name}' from ${go.name} (a field with a json tag), or mark it optional (\`${name}?:\`) in ${other.name} and handle its absence.`,
      });
    }
    return violations;
  }

  /**
   * Pair fields spelled in different case styles across the two sides, remove
   * them from both maps, and report each pair whose wire spelling no code in
   * the reading language ever names: those are read as sent, so the declared
   * spelling is always undefined. A pair whose wire spelling is named somewhere
   * is a converted view (`raw.signature_unknown` → `signatureUnknown`).
   */
  private checkSpellingPairs(
    refFields: Map<string, SchemaField>,
    curFields: Map<string, SchemaField>,
    reference: SchemaDefinition,
    current: SchemaDefinition,
  ): SchemaViolation[] {
    const violations: SchemaViolation[] = [];
    const fold = (n: string) => n.toLowerCase().replace(/[-_]/g, '');
    const curByFold = new Map<string, string>();
    for (const name of curFields.keys()) if (!refFields.has(name)) curByFold.set(fold(name), name);
    const wire = reference.language === 'go' ? reference : current.language === 'go' ? current : null;
    const reader = wire === reference ? current : reference;
    for (const [refName] of [...refFields]) {
      if (curFields.has(refName)) continue;
      const curName = curByFold.get(fold(refName));
      if (!curName) continue;
      refFields.delete(refName);
      curFields.delete(curName);
      if (!wire) continue;
      const wireName = wire === reference ? refName : curName;
      const readName = wire === reference ? curName : refName;
      // Without property names for the reading language there is no evidence
      // of a conversion, so the pair is reported. Go writing the reader's
      // spelling as a map key means a hand-built response sends it.
      if (this.propertyNames.get(reader.language)?.has(wireName)) continue;
      if (this.propertyNames.get('go')?.has(readName)) continue;
      violations.push({
        file: reader.file,
        line: reader.line,
        severity: 'severe',
        message: `${wire.name} (${where(wire)}) sends '${wireName}', but ${reader.name} declares '${readName}' and no ${reader.language} code reads '${wireName}'. Read from the response as sent, '${readName}' is always undefined.`,
        rule: 'missing-field',
        violationType: 'missing-field',
        schemas: [reference, current],
        fieldName: wireName,
        suggestion: `Rename '${readName}' to '${wireName}' in ${reader.name}, or convert the response's keys to '${readName}' where it is read.`,
        analyzer: 'schema-validator',
        category: 'cross-language-schema',
      });
    }
    return violations;
  }

  /**
   * Check for required fields missing from the current schema.
   */
  private checkMissingFields(
    refFields: Map<string, SchemaField>,
    curFields: Map<string, SchemaField>,
    reference: SchemaDefinition,
    current: SchemaDefinition
  ): SchemaViolation[] {
    const violations: SchemaViolation[] = [];

    for (const [fieldName, refField] of refFields) {
      if (!refField.required || curFields.has(fieldName)) continue;
      violations.push({
        file: current.file,
        line: current.line,
        severity: 'severe',
        message: `${reference.name} (${where(reference)}) always has '${fieldName}' (${refField.type}), but ${current.name} does not declare it, so code using ${current.name} cannot see it.`,
        rule: "missing-field",
        violationType: 'missing-field',
        schemas: [reference, current],
        fieldName,
        suggestion: `Add field '${fieldName}: ${refField.type}' to ${current.name}`,
        analyzer: 'schema-validator',
        category: 'cross-language-schema'
      });
    }

    return violations;
  }

  /**
   * Check for fields present in the current schema but missing from the reference.
   */
  private checkExtraFields(
    refFields: Map<string, SchemaField>,
    curFields: Map<string, SchemaField>,
    reference: SchemaDefinition,
    current: SchemaDefinition
  ): SchemaViolation[] {
    const violations: SchemaViolation[] = [];

    if (this.options.allowAdditionalFields) return violations;

    for (const [fieldName] of curFields) {
      if (refFields.has(fieldName)) continue;
      violations.push({
        file: current.file,
        line: current.line,
        severity: 'severe',
        message: `${current.name} declares '${fieldName}', but ${reference.name} (${where(reference)}) has no such field, so it is never sent and always undefined when read.`,
        rule: 'extra-field',
        violationType: 'extra-field',
        schemas: [reference, current],
        fieldName,
        suggestion: `Remove field '${fieldName}' or add it to the reference schema`,
        analyzer: 'schema-validator',
        category: 'cross-language-schema'
      });
    }

    return violations;
  }

  /**
   * Check type/constraint compatibility for fields present in both schemas.
   */
  private checkFieldTypes(
    refFields: Map<string, SchemaField>,
    curFields: Map<string, SchemaField>,
    reference: SchemaDefinition,
    current: SchemaDefinition
  ): SchemaViolation[] {
    const violations: SchemaViolation[] = [];

    for (const [fieldName, refField] of refFields) {
      const curField = curFields.get(fieldName);
      if (!curField) continue;

      const cmp: FieldComparison = { fieldName, refField, curField, reference, current };
      const typeViolation = this.compareFieldTypes(cmp);
      if (typeViolation) violations.push(typeViolation);
    }

    return violations;
  }

  /**
   * Compare field types between schemas
   */
  private compareFieldTypes(cmp: FieldComparison): SchemaViolation | null {
    const { fieldName, refField, curField, reference: refSchema, current: curSchema } = cmp;
    const normalizedRefType = wireType(normalizeType(refField.type, refSchema.language));
    const normalizedCurType = wireType(normalizeType(curField.type, curSchema.language));

    if (wireShapesMatch(normalizedRefType, normalizedCurType)) return null;
    return {
      file: curSchema.file,
      line: curSchema.line,
      severity: 'severe',
      message: `'${fieldName}' is ${normalizedRefType} in ${refSchema.name} (${where(refSchema)}) but ${normalizedCurType} in ${curSchema.name}, so code using ${curSchema.name} treats the value as the wrong kind.`,
      rule: "schema-field-mismatch",
      violationType: 'schema-field-mismatch',
      schemas: [refSchema, curSchema],
      fieldName,
      expectedType: normalizedRefType,
      actualType: normalizedCurType,
      suggestion: `Make '${fieldName}' ${normalizedRefType} in ${curSchema.name}, or change ${refSchema.name} if it is the side that is wrong.`,
      analyzer: 'schema-validator',
      category: 'cross-language-schema'
    };
  }

}

// ---------------------------------------------------------------------------
// Stateless utilities (pure functions — no validator state)
// ---------------------------------------------------------------------------

/**
 * Group schemas by name
 */
function groupSchemasByName(schemas: SchemaDefinition[]): Map<string, SchemaDefinition[]> {
  const groups = new Map<string, SchemaDefinition[]>();

  for (const schema of schemas) {
    const normalizedName = normalizeSchemaName(schema.name);
    if (!groups.has(normalizedName)) {
      groups.set(normalizedName, []);
    }
    groups.get(normalizedName)!.push(schema);
  }

  return groups;
}

/** A Go struct named as something Go decodes from the client. */
const GO_REQUEST_NAME = /(Request|Req|Body|Input|Params|Payload|Command|Form)$/;

/** Whether Go reads this pair's JSON (a request body) rather than sends it. */
function goReadsSchema(go: SchemaDefinition, other: SchemaDefinition): boolean {
  return GO_REQUEST_NAME.test(go.name) || GO_REQUEST_NAME.test(other.name);
}

/** `file.go:12`: where a schema is declared, for messages. */
function where(schema: SchemaDefinition): string {
  return `${schema.file.split('/').pop()}:${schema.line}`;
}

/**
 * Per language, every property name its code declares or reads, from the
 * `property-names` entities.
 * @param entities The cross-language entities.
 * @returns The names by language (`javascript` folded into `typescript`).
 */
export function extractPropertyNames(
  entities: ReadonlyArray<{ type: string; language: string; metadata?: { names?: unknown } }>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const e of entities) {
    const names = e.metadata?.names;
    if (e.type !== 'property-names' || !Array.isArray(names)) continue;
    const lang = e.language === 'javascript' ? 'typescript' : e.language;
    const set = out.get(lang) ?? new Set<string>();
    for (const n of names) if (typeof n === 'string') set.add(n);
    out.set(lang, set);
  }
  return out;
}

/**
 * Normalize schema name for comparison
 */
function normalizeSchemaName(name: string): string {
  // Lowercase and strip separators only, so snake_case (TS) and PascalCase (Go)
  // spellings of the same logical schema group together. Do NOT strip
  // request/response/dto/model suffixes — those are distinct schemas, and
  // stripping them collapsed e.g. User, UserDto, and UserRequest into one
  // group, producing false missing/extra-field pairs.
  return name.toLowerCase().replace(/[-_]/g, '');
}

/**
 * Count cross-language schema pairs — groups of the same logical schema name
 * implemented in ≥2 languages. Returns the number of comparisons
 * {@link SchemaValidator.validateSchemas} would perform (one reference plus
 * every additional language per group). A single-language corpus (or one with
 * no schemas at all) yields zero, which the caller uses to report "no
 * cross-language pairs found" instead of a misleadingly clean zero.
 * @param schemas
 * @returns
 */
export function countCrossLanguagePairs(schemas: SchemaDefinition[]): number {
  return crossLanguagePairs(schemas).length;
}

/** Below this share of shared wire field names, two same-named types are not
 *  the same contract: a TS `interface Monitor { name; status; uptime }` for a
 *  UI widget and a Go `type Monitor struct` for a database row share a name,
 *  not a shape. */
export const MIN_SHARED_FIELD_SHARE = 0.5;

/**
 * Shared field names over the smaller side's field count (0 when either is empty).
 *
 * @param a One side of the candidate pair.
 * @param b The other side.
 * @returns The share in [0, 1].
 */
export function sharedFieldShare(a: SchemaDefinition, b: SchemaDefinition): number {
  const smaller = Math.min(a.fields.length, b.fields.length);
  if (smaller === 0) return 0;
  // Case-insensitive: pairing asks "is this the same contract?", and an
  // untagged Go `ID` beside a TS `id` is — the comparison that follows then
  // reports the case mismatch on the wire.
  const names = new Set(a.fields.map((f) => f.name.toLowerCase()));
  return b.fields.filter((f) => names.has(f.name.toLowerCase())).length / smaller;
}

/**
 * The cross-language pairs to compare: within each same-name group, the first
 * language is the reference, and every other language contributes the schema
 * that shares the most wire field names with a reference schema — compared only
 * when that share reaches {@link MIN_SHARED_FIELD_SHARE}. (Taking the first
 * schema per language compared whichever same-named type was found first.)
 *
 * @param schemas Every extracted schema, all languages.
 * @returns The [reference, other-language] pairs to validate.
 */
export function crossLanguagePairs(schemas: SchemaDefinition[]): Array<[SchemaDefinition, SchemaDefinition]> {
  const pairs: Array<[SchemaDefinition, SchemaDefinition]> = [];
  for (const group of groupSchemasByName(schemas).values()) {
    const byLanguage = new Map<string, SchemaDefinition[]>();
    for (const s of group) byLanguage.set(s.language, [...(byLanguage.get(s.language) ?? []), s]);
    if (byLanguage.size < 2) continue;
    const [references, ...others] = [...byLanguage.values()];
    for (const candidates of others) {
      let best: [SchemaDefinition, SchemaDefinition] | null = null;
      let bestShare = 0;
      for (const ref of references) {
        for (const cur of candidates) {
          const share = sharedFieldShare(ref, cur);
          if (share > bestShare) { best = [ref, cur]; bestShare = share; }
        }
      }
      if (best && bestShare >= MIN_SHARED_FIELD_SHARE) pairs.push(closerCounterpart(best, schemas));
    }
  }
  return pairs;
}

/** Folded field names: `signature_unknown`, `signatureUnknown` and
 *  `SIGNATURE_UNKNOWN` are one name. */
function foldedNames(schema: SchemaDefinition): Set<string> {
  return new Set(schema.fields.map((f) => f.name.toLowerCase().replace(/[-_]/g, '')));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  let shared = 0;
  for (const n of a) if (b.has(n)) shared++;
  const union = a.size + b.size - shared;
  return union === 0 ? 0 : shared / union;
}

/** A pair this much closer in shape than the same-named one replaces it. */
const CLOSER_MARGIN = 0.15;
/** ...and only when it is itself this close. */
const CLOSER_MIN = 0.6;

/**
 * Replace a same-named pair with a differently named counterpart when that one
 * is plainly the same shape and the same-named one is not: a TS admin
 * `SessionInfo` that mirrors Go's `InternalSessionAdminInfo` field for field,
 * not Go's public `SessionInfo`.
 *
 * @param pair The same-named [reference, current] pair.
 * @param schemas Every schema, for the alternatives.
 * @returns The pair to compare.
 */
function closerCounterpart(pair: [SchemaDefinition, SchemaDefinition], schemas: SchemaDefinition[]): [SchemaDefinition, SchemaDefinition] {
  const [ref, cur] = pair;
  const refNames = foldedNames(ref);
  const curNames = foldedNames(cur);
  let best = pair;
  let bestScore = jaccard(refNames, curNames);
  const floor = bestScore + CLOSER_MARGIN;
  for (const s of schemas) {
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

/**
 * Canonical primitive aliases per language.
 *
 * Maps each language's primitive spellings to a canonical category name
 * (`string` / `number` / `boolean` / `datetime` / `any`). Numeric aliases stay
 * one category — for a cross-language API contract a TS `number` legitimately
 * represents both Go `int64` and `float64`, so splitting integer vs float would
 * manufacture false mismatches. Non-primitive (named/structural) types are not
 * in this table; they are normalized structurally by {@link normalizeType}.
 */
const PRIMITIVE_ALIASES: Record<string, Record<string, string>> = {
  'typescript': {
    'string': 'string',
    'number': 'number',
    'bigint': 'number',
    'integer': 'number',
    'long': 'number',
    'double': 'number',
    'float': 'number',
    'boolean': 'boolean',
    'bool': 'boolean',
    'Date': 'datetime',
    'any': 'any',
    'unknown': 'any',
    'object': 'any',
  },
  'go': {
    'string': 'string',
    'int': 'number', 'int8': 'number', 'int16': 'number', 'int32': 'number', 'int64': 'number',
    'uint': 'number', 'uint8': 'number', 'uint16': 'number', 'uint32': 'number', 'uint64': 'number', 'uintptr': 'number',
    'byte': 'number', 'rune': 'number',
    'float32': 'number', 'float64': 'number',
    'bool': 'boolean',
    'time.Time': 'datetime',
    // Already-encoded JSON, passed through as whatever value it holds.
    'json.RawMessage': 'any',
    'any': 'any', 'interface{}': 'any', 'interface': 'any',
  },
  'python': {
    'str': 'string',
    'int': 'number',
    'float': 'number',
    'bool': 'boolean',
    'datetime': 'datetime',
    'date': 'datetime',
  },
};

/** Union members that contribute nullability and nothing else to a type. */
const NULL_MARKERS = new Set(['null', 'undefined', 'void', 'nil']);

/**
 * Strip nullability from a type: Go `*T` / TS `?T` leading markers, and
 * `null`/`undefined`/`void`/`nil` union members. A type whose union is entirely
 * null markers reduces to `null`; a multi-member union that survives is left
 * joined (a genuine union is a distinct shape).
 */
function stripNullability(type: string): string {
  let t = type.trim();
  while (t.startsWith('*') || t.startsWith('?')) t = t.slice(1).trim();
  if (t.includes('|')) {
    const members = t.split('|').map(m => m.trim()).filter(m => !NULL_MARKERS.has(m));
    if (members.length === 0) return 'null';
    if (members.length === 1) return members[0];
    return members.join('|');
  }
  return t;
}

/**
 * Normalize a type name to a canonical structural form, cross-language.
 *
 * The old proxy returned a handful of mapped primitives and fell back to the
 * raw string for everything else, so equivalent cross-language spellings were
 * judged by exact string equality: Go `[]User` vs TS `User[]`, Go `*string` vs
 * TS `string`, Go `map[string]User` vs TS `Record<string, User>`, and any Go
 * numeric alias absent from the map all fired as false mismatches.
 *
 * The real computation folds those spellings to a common form:
 *   - nullability is stripped (`*T`, `?T`, `| null`),
 *   - containers are normalized (`[]T` / `T[]` / `[N]T` / `Array<T>` →
 *     `list<T>`; `map[K]V` / `Record<K,V>` → `map<K,V>`), recursively,
 *   - primitive leaves are mapped via {@link PRIMITIVE_ALIASES}.
 *
 * A named type with no alias maps through unchanged, so two identical named
 * types still compare equal and two different named types still differ.
 */
function listType(inner: string, language: string): string {
  return `list<${normalizeType(inner, language)}>`;
}

function normalizeType(type: string, language: string): string {
  // One line, no comments: a multi-line inline type (`Array<{\n  id: …\n}>`)
  // reads the same as its one-line spelling.
  const t = stripNullability(type.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' '));
  if (!t) return 'any';

  // Map: `map[K]V` (Go) / `Record<K,V>` / `Map<K,V>` (TS).
  let m = t.match(/^map\[(.+)\](.+)$/);
  if (m) return `map<${normalizeType(m[1], language)},${normalizeType(m[2], language)}>`;
  m = t.match(/^(?:Record|Map)<(.+),\s*(.+)>$/);
  if (m) return `map<${normalizeType(m[1], language)},${normalizeType(m[2], language)}>`;

  // Slice / array: `[]T` and `[N]T` (Go) / `T[]` (TS) / `Array<T>` / `List<T>`.
  m = t.match(/^\[\](.+)$/) || t.match(/^\[[0-9]*\](.+)$/);
  if (m) return listType(m[1], language);
  m = t.match(/^\((.+)\)\[\]$/) || t.match(/^(.+)\[\]$/);
  if (m) return listType(m[1], language);
  m = t.match(/^(?:Array|List|ArrayList)<(.+)>$/);
  if (m) return listType(m[1], language);

  return PRIMITIVE_ALIASES[language]?.[t] || t;
}

/**
 * The type as it travels in JSON, the wire these contracts describe. JSON has no
 * date type: Go's encoding/json writes `time.Time` as an RFC 3339 string, so a
 * `datetime` is a `string` on the wire. A TS union of string literals
 * (`'raw' | 'assembled'`) is a string the reader narrows, so it is `string` too.
 * Applied inside lists and maps.
 * @param type A normalized type (`datetime`, `list<'a'|'b'>`).
 * @returns The type as JSON carries it (`string`, `list<string>`).
 */
export function wireType(type: string): string {
  const literalUnion = /^'[^']*'(?:\|'[^']*')*$|^"[^"]*"(?:\|"[^"]*")*$/;
  return type
    .replace(/\bdatetime\b/g, 'string')
    .replace(/(^|[<,])([^<>,]+)(?=$|[>,])/g, (_m, pre: string, t: string) => pre + (literalUnion.test(t.trim()) ? 'string' : t));
}

/** Canonical primitive categories after normalization. */
const WIRE_PRIMITIVES = new Set(['string', 'number', 'boolean', 'any', 'null']);

/** A JSON object on the wire: an inline object type, a map, or a named type
 *  that is not a primitive (a struct / interface). Two object shapes are not
 *  judged by their type names, which differ across languages by convention
 *  (`userInfo` / `UserInfo`, `pkg.Profile` / `UserProfile`); their members are compared where the nested types
 *  are themselves paired. */
function isObjectShape(type: string): boolean {
  const t = type.trim();
  if (t.startsWith('{') || t.startsWith('map<')) return true;
  // An intersection of object shapes (`Layout & { text: string }`).
  if (t.includes('&')) return t.split('&').every((part) => isObjectShape(part));
  return /^[A-Za-z_][\w.]*$/.test(t) && !WIRE_PRIMITIVES.has(t);
}

/**
 * Whether two normalized field types describe the same JSON shape: equal, a
 * wildcard on either side, two object shapes, or lists of matching shapes.
 * @param a The reference type.
 * @param b The current type.
 * @returns True when the JSON shapes match.
 */
export function wireShapesMatch(a: string, b: string): boolean {
  if (a === b || a === 'any' || b === 'any') return true;
  const la = a.match(/^list<([\s\S]+)>$/);
  const lb = b.match(/^list<([\s\S]+)>$/);
  if (la && lb) return wireShapesMatch(la[1], lb[1]);
  return isObjectShape(a) && isObjectShape(b);
}


// ---------------------------------------------------------------------------
// Schema extraction (pure functions — no validator state)
// ---------------------------------------------------------------------------

/**
 * Extract schema definitions from entities
 * @param entities
 * @returns
 */
export function extractSchemas(entities: CrossLanguageEntity[]): SchemaDefinition[] {
  const schemas: SchemaDefinition[] = [];
  // Named types that are a primitive on the wire (Go `type Kind string`, TS
  // `type Kind = 'a' | 'b'`), per language, so a field typed by the alias is
  // compared as the primitive it marshals to.
  const aliases = new Map<string, Map<string, string>>();
  for (const entity of entities) {
    if (entity.type !== 'type-alias' || typeof entity.metadata?.aliasOf !== 'string') continue;
    const lang = entity.language === 'javascript' ? 'typescript' : entity.language;
    const table = aliases.get(lang) ?? new Map<string, string>();
    table.set(entity.name, entity.metadata.aliasOf);
    aliases.set(lang, table);
  }

  for (const entity of entities) {
    // TypeScript interfaces
    if (entity.language === 'typescript' && entity.type === 'interface') {
      const schema = extractTypeScriptInterface(entity);
      if (schema) schemas.push(schema);
    }

    // Go structs
    if (entity.language === 'go' && entity.type === 'struct') {
      const schema = extractGoStruct(entity);
      if (schema) schemas.push(schema);
    }

    // protobuf / GraphQL / JSON Schema files are detected but NOT extracted
    // here. Pushing an empty-field schema for them silently degrades a real
    // comparison into a spurious "missing/extra field" or a false "clean".
    // Callers surface them via getUnimplementedSchemaExtractions() as a
    // notApplicable reason ("protobuf extraction not implemented") instead.
  }

  flattenEmbeddedGoFields(schemas, entities);
  for (const schema of schemas) {
    const table = aliases.get(schema.language);
    if (!table) continue;
    for (const field of schema.fields) field.type = resolveAliases(field.type, table);
  }
  return schemas;
}

/**
 * Lift embedded Go struct fields into the embedding struct, as encoding/json
 * marshals them: an untagged embedded `Base` or `*Base` contributes Base's wire
 * fields (recursively). An embedded type the corpus does not define marks the
 * schema open: its fields are sent but unknown here.
 */
function flattenEmbeddedGoFields(schemas: SchemaDefinition[], entities: CrossLanguageEntity[]): void {
  const structs = new Map<string, CrossLanguageEntity>();
  for (const e of entities) if (e.language === 'go' && e.type === 'struct' && !structs.has(e.name)) structs.set(e.name, e);
  const wireFields = (entity: CrossLanguageEntity, seen: Set<string>): { fields: SchemaField[]; open: boolean } => {
    const fields: SchemaField[] = [];
    let open = false;
    for (const field of entity.metadata?.fields ?? []) {
      if (!field.embedded) continue;
      const tagged = /json:"([^",]+)/.exec(field.tag ?? '');
      if (tagged && tagged[1] !== '-') {
        fields.push({ name: tagged[1], type: field.type, required: !/omitempty/.test(field.tag) && !String(field.type).startsWith('*') });
        continue;
      }
      if (tagged) continue; // json:"-"
      const base = String(field.embedded).replace(/^\*/, '').replace(/^.*\./, '');
      const target = structs.get(base);
      if (!target || seen.has(base)) { open = open || !target; continue; }
      const own = extractGoStruct(target);
      fields.push(...(own?.fields ?? []));
      const deeper = wireFields(target, new Set([...seen, base]));
      fields.push(...deeper.fields);
      open = open || deeper.open;
    }
    return { fields, open };
  };
  for (const schema of schemas) {
    if (schema.type !== 'go-struct') continue;
    const entity = entities.find((e) => e.id === schema.id);
    if (!entity) continue;
    const lifted = wireFields(entity, new Set([entity.name]));
    const present = new Set(schema.fields.map((f) => f.name));
    // A field declared on the struct itself wins over a lifted one.
    for (const f of lifted.fields) if (!present.has(f.name)) { schema.fields.push(f); present.add(f.name); }
    if (lifted.open) schema.open = true;
  }
}

/** Replace each alias name in a type expression (a Go `pkg.Name` qualifier
 *  included) with the primitive it stands for. */
function resolveAliases(type: string, table: ReadonlyMap<string, string>): string {
  return type.replace(/\b(?:[A-Za-z_]\w*\.)?([A-Za-z_]\w*)\b/g, (whole, name: string) => table.get(name) ?? whole);
}

function extractTypeScriptInterface(entity: CrossLanguageEntity): SchemaDefinition | null {
  if (entity.type !== 'interface') return null;

  return {
    id: entity.id,
    name: entity.name,
    type: 'typescript-interface',
    language: 'typescript',
    file: entity.file,
    line: entity.startLine || 0,
    fields: entity.parameters?.map(param => ({
      name: param.name,
      // The interface member's type arrives as its annotation text (`: string`).
      type: (param.type ?? '').replace(/^\s*:\s*/, '') || 'any',
      required: !param.optional,
      description: param.description
    })) || []
  };
}

/**
 * True when a Go field type is a non-nilable value type (hence always present),
 * i.e. "required". Nilable reference types — pointers, slices, maps, channels,
 * functions, and the built-in interface types — are optional.
 * @param type
 * @returns
 */
export function isGoValueType(type: string | undefined): boolean {
  if (!type) return false;
  const t = type.trim();
  if (t === 'interface' || t === 'interface{}' || t === 'any' || t === 'error') {
    return false;
  }
  // Nilable reference types. `[]` is a slice (nilable); `[N]` is a fixed-size
  // array (value type), so only the empty-bracket form is nilable.
  if (t.startsWith('*')) return false;       // pointer
  if (t.startsWith('[]')) return false;       // slice
  if (t.startsWith('map[')) return false;     // map
  if (t.startsWith('chan') || t.startsWith('<-chan')) return false; // channel
  if (t.startsWith('func')) return false;     // function
  return true;
}

function extractGoStruct(entity: CrossLanguageEntity): SchemaDefinition | null {
  if (entity.type !== 'struct') return null;

  const fields = (entity.metadata?.fields ?? []).flatMap((field: any) => {
    if (field.embedded) return []; // lifted by flattenEmbeddedGoFields
    const wire = goJsonWireField(field.name, field.tag);
    if (!wire) return [];
    return [{
      name: wire.name,
      type: field.type,
      // A Go field is required iff it is a non-nilable value type and not
      // `omitempty`. Pointers (`*T`), slices, maps, channels, functions, and
      // interfaces are nilable and therefore optional. The old `isExported`
      // proxy was inverted: exportedness is a visibility signal, not a
      // requiredness one.
      required: isGoValueType(field.type) && !wire.omitEmpty,
      description: field.tag,
    }];
  });

  return {
    id: entity.id,
    name: entity.name,
    type: 'go-struct',
    language: 'go',
    file: entity.file,
    line: entity.startLine || 0,
    fields
  };
}

/**
 * The JSON name a Go struct field has on the wire, as `encoding/json` decides
 * it: the `json:"name"` tag when present, else the Go field name. Null for a
 * field that never reaches the wire — `json:"-"`, or unexported (lowercase).
 * The TypeScript side of a cross-language pair names the wire field, so the Go
 * side must too: `ID string \`json:"id"\`` is the client's `id`, not `ID`.
 *
 * @param name The Go field name.
 * @param tag The raw struct tag, if any.
 * @returns The wire name and whether `omitempty` is set, or null.
 */
export function goJsonWireField(name: string, tag: string | undefined): { name: string; omitEmpty: boolean } | null {
  if (!name || !/^[A-Z]/.test(name)) return null; // unexported: never marshalled
  const m = /json:"([^"]*)"/.exec(tag ?? '');
  if (!m) return { name, omitEmpty: false };
  const [tagName, ...options] = m[1].split(',');
  if (tagName === '-' && options.length === 0) return null;
  return { name: tagName || name, omitEmpty: options.includes('omitempty') };
}

export interface UnimplementedSchemaExtraction {
  language: 'protobuf' | 'graphql' | 'json-schema';
  reason: string;
}

/**
 * Detect schema-bearing files whose extraction is not implemented yet, so a
 * caller can state the gap as a notApplicable reason ("protobuf extraction not
 * implemented") rather than silently comparing nothing. Returns one entry per
 * distinct unimplemented language present in the corpus.
 * @param entities The cross-language schema entities to inspect for file extensions.
 * @returns One entry per distinct unimplemented language present in the corpus.
 */
export function getUnimplementedSchemaExtractions(entities: CrossLanguageEntity[]): UnimplementedSchemaExtraction[] {
  const seen = new Set<string>();
  const result: UnimplementedSchemaExtraction[] = [];

  const note = (language: 'protobuf' | 'graphql' | 'json-schema') => {
    if (seen.has(language)) return;
    seen.add(language);
    result.push({ language, reason: `${language} extraction not implemented` });
  };

  for (const entity of entities) {
    if (entity.file.endsWith('.proto')) note('protobuf');
    else if (entity.file.endsWith('.graphql') || entity.file.endsWith('.gql')) note('graphql');
    else if (entity.file.endsWith('.json') && entity.name.toLowerCase().includes('schema')) note('json-schema');
  }

  return result;
}
