import type { Resolution } from '../types.js';

/**
 * Rule Registry — canonical mapping of every emitted rule/violation-type ID
 * to its emitting analyzer and its consumer-facing contract.
 *
 * This is the ONE place that asserts "each rule ID has exactly one emitter."
 * If you add a new emitted ID to an analyzer, add it here. The enforcement
 * test (`registry enforces one emitter per rule ID`) fails the suite on
 * duplicate entries — preventing the collision class where two analyzers
 * emit the same string.
 *
 * The schema rule `type-mismatch` and the cross-language contract's field
 * mismatch once shared one ID; the contract's is `schema-field-mismatch`.
 *
 * NOTE: the api-contract analyzer and its rules were removed (rules in 4.1.0,
 * the unwired extraction module after it); its name stays allowlisted only.
 *
 * NOTE: invariants analyzer rule IDs are user-defined and variable —
 * `config-error` and `engine-error` are diagnostics (not violations), see
 * `CoverageDiagnostic.kind`; they no longer have registry entries.
 *
 * Spec 37 R2: every entry carries `resolvable`, `message`, `docs`, and
 * `thresholds`. Missing any field is a build failure (the interface makes
 * them required; the registry test re-asserts the contract at runtime).
 *
 * Spec 45 R1: there is no per-rule `gating` opt-in. Every registered rule
 * participates in the blocking gate; whether a finding blocks is decided by
 * severity (R2) at the gate, not by a flag on the rule.
 */

/**
 * One rule's canonical metadata in `RULE_REGISTRY`: its message, docs, thresholds,
 * input sources, known-answer samples and whether it must name a resolution.
 * Reports, coverage and the gate look rules up here by rule ID.
 */
export interface RuleRegistryEntry {
  /**
   * Spec 33 Item 14 — the input sources this rule consumes (legacy pipeline
   * metadata; derived coverage, Spec 68 §8, supersedes it). Each entry is one of:
   *   - `'files'` — the analyzer ran on ≥1 parsed source file;
   *   - a fact-key — a visitor/reducer name (e.g. `'schema-json'`, `'function-index'`)
   *     whose per-file facts were non-empty this run;
   *   - an index table — a table name (e.g. `'schema_usage'`, `'functions'`) that
   *     held ≥1 row at coverage-build time.
   */
  input?: string[];
  /**
   * Spec 37 R1 — whether this rule can produce a `resolution` (a specific next
   * action naming concrete symbols/files/lines) for every occurrence it emits.
   * A `resolvable` rule that emits without a resolution still gates (Spec 45
   * R1); the missing action is recorded as a gap, not grounds to skip
   * enforcement.
   */
  resolvable: boolean;
  /**
   * Spec 37 R2 — the rule's message as a template, not a string built at the
   * emit site. One place per rule where wording lives. Placeholders use
   * `{snake_case}` for concrete symbols the emit site substitutes.
   */
  message: string;
  /**
   * Spec 37 R2 — a stable identifier for the rule's explanation. Not a URL the
   * agent must fetch (guidance travels inline per R1); this is for humans
   * reading reports. The rule ID itself is the canonical slug.
   */
  docs: string;
  /**
   * Spec 37 R2 — the config keys (dot-separated paths within the analyzer's
   * namespace) that tune this rule, so Spec 36 R5's threshold reporting can
   * name them and Spec 38 R1's `--print-config` can resolve them. Empty for
   * rules with no tunable threshold.
   */
  thresholds: string[];
  /**
   * Why the thresholds are set where they are. Required whenever a rule carries a
   * tunable size threshold — a number must never be an unexplained magic value.
   * For a re-calibration, record the "old → new → why" so the decision is auditable
   * (the Spec 33 failure: 50→100 / 4→6 silently dropped 660 single-responsibility
   * findings because the change was a side effect, not a reasoned decision).
   */
  thresholdRationale?: string;
  /**
   * Spec 37 R3 — inline valid/invalid samples for this rule. At least one
   * valid sample must be a near-miss (syntactically close to an invalid case
   * but semantically different). Invalid samples on a resolvable rule must
   * assert the expected `resolution`.
   */
  samples: RuleSamples;
}

/**
 * A single valid or invalid sample for a rule (Spec 37 R3).
 *
 * `valid` samples are cases the rule must NOT flag; `invalid` samples are
 * cases it MUST flag. A `nearMiss` valid sample is syntactically close to an
 * invalid case but semantically different — the shape-matching false-positive
 * that the six historical regressions (pool.length, COUNT/WHERE receivers,
 * createTable-not-ORM, createElement(Button), escapeSql(x), class-in-CSS-comment)
 * all shared.
 */
export interface RuleSample {
  /** Source text (or other input) that the rule must flag (invalid) or must not flag (valid). */
  code: string;
  /** The sample's file name, relative to its own directory (`price.test.ts`); inferred from `code` when absent. */
  path?: string;
  /** Files the sample needs beside it (a package.json, a schema, a second module), by path relative to its directory. */
  files?: Readonly<Record<string, string>>;
  /** The sample file's content before the edit, for a rule that judges a change (a raised timeout, a removed assertion). */
  before?: string;
  /** The sample (with its `files`) is a whole project of its own: a project-wide rule judges it alone. */
  ownProject?: boolean;
  /** `analyzerConfigs` for an own-project sample, for a rule a project turns on (`validatorBypass`). */
  config?: Record<string, Record<string, unknown>>;
  /** The root `package.json` dependencies of an own-project sample, in place of the shared sample set (a workspace root that declares no driver). */
  dependencies?: Readonly<Record<string, string>>;
  /** True when this valid sample is a near-miss. */
  nearMiss?: boolean;
  /** The resolution the rule must produce for this invalid sample (resolvable rules only). */
  resolution?: Resolution;
}

/** The set of inline samples a rule declares (Spec 37 R3). */
export interface RuleSamples {
  valid: RuleSample[];
  invalid: RuleSample[];
}

/** The records a conventions sample's 24 conforming files are about. */
const CONVENTION_NOUNS = ['user', 'order', 'invoice', 'account', 'project', 'team', 'member', 'report', 'invite', 'token', 'session', 'plan',
  'price', 'refund', 'ticket', 'comment', 'label', 'folder', 'upload', 'webhook', 'device', 'address', 'payment', 'audit'];

/**
 * One conforming file per noun: the convention a conventions sample is judged against (24 ≥ minCorpus 20).
 * @param make - The file's text for a noun and its capitalised form.
 * @param ext - The files' extension, which picks their language.
 * @returns The files by name.
 */
export function conventionCorpus(make: (noun: string, Noun: string) => string, ext = 'ts'): Record<string, string> {
  return Object.fromEntries(CONVENTION_NOUNS.map((n) => [`${n}.${ext}`, make(n, n[0].toUpperCase() + n.slice(1))]));
}

/** Exported camelCase functions, one per file. */
const CONVENTION_NAMING_CORPUS = conventionCorpus((n, N) => `/** Loads one ${n}. */\nexport function load${N}(id: string): string { return id; }\n`);

/** A named import of node:path in every file. */
const CONVENTION_IMPORT_CORPUS = conventionCorpus((n) =>
  `/** The ${n} file path. */\nimport { join } from 'node:path';\n\nexport function ${n}Path(dir: string): string { return join(dir, '${n}'); }\n`);

/** Every fetch awaited inside try/catch. */
const CONVENTION_ERROR_CORPUS = conventionCorpus((n, N) =>
  `/** Fetches one ${n}. */\ndeclare function fetchJson(url: string): Promise<unknown>;\nexport async function fetch${N}(id: string): Promise<unknown> {\n  try {\n    return await fetchJson('/${n}s/' + id);\n  } catch (err) {\n    console.error(err);\n    return null;\n  }\n}\n`);

/** Every caller of connect releases the connection it got, beside the pool module. */
const CONVENTION_PAIR_CORPUS = {
  ...conventionCorpus((n, N) =>
    `/** Counts ${n}s. */\nimport { connect } from './db';\n\nexport function count${N}s(): number {\n  const conn = connect();\n  const total = conn.count('${n}s');\n  conn.release();\n  return total;\n}\n`),
  'db.ts': '/** The connection pool. */\nexport class Connection {\n  /** Rows in a table. */\n  count(table: string): number { return table.length; }\n\n  /** Returns the connection to the pool. */\n  release(): void {}\n}\n\n/** Takes a connection from the pool. */\nexport function connect(): Connection { return new Connection(); }\n',
};

/** The one table the table-lifecycle samples write or read. */
const AUDIT_LOG_DDL = "CREATE TABLE audit_log (id TEXT PRIMARY KEY, action TEXT NOT NULL);\n";

/** The go.mod of a Go sample project. */
const GO_MOD_SAMPLES = "module samples\n\ngo 1.22\n";

/** A Go wire type the wire-contract samples pair a TypeScript type with. */
const GO_API_CREATE_USER = "// Package api holds the wire types the client mirrors.\npackage api\n\n// CreateUserRequest is the body the API decodes to create a user.\ntype CreateUserRequest struct {\n\tEmail string `json:\"email\"`\n\tRole  string `json:\"role\"`\n}\n";

/** A Go wire type the wire-contract samples pair a TypeScript type with. */
const GO_API_USER = "// Package api holds the wire types the client mirrors.\npackage api\n\n// User is the user resource as the API serves it.\ntype User struct {\n\tID    string `json:\"id\"`\n\tAge   int    `json:\"age\"`\n\tAdmin bool   `json:\"admin\"`\n}\n";

/** A sample JSON schema shared by a rule's valid and invalid samples. */
const SCHEMA_ID_REQUIRED = "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"id\": {\n      \"type\": \"integer\"\n    }\n  },\n  \"required\": [\n    \"id\"\n  ]\n}\n";

/** A sample JSON schema shared by a rule's valid and invalid samples. */
const SCHEMA_AGE_TYPED = "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"age\": {\n      \"type\": \"integer\"\n    }\n  }\n}\n";

/** A sample JSON schema shared by a rule's valid and invalid samples. */
const SCHEMA_NAME_MINLENGTH = "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"name\": {\n      \"type\": \"string\",\n      \"minLength\": 2\n    }\n  }\n}\n";

/** A sample JSON schema shared by a rule's valid and invalid samples. */
const SCHEMA_CODE_MAXLENGTH = "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"code\": {\n      \"type\": \"string\",\n      \"maxLength\": 5\n    }\n  }\n}\n";

/** A sample JSON schema shared by a rule's valid and invalid samples. */
const SCHEMA_EMAIL_PATTERN = "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"email\": {\n      \"type\": \"string\",\n      \"pattern\": \"^[^@]+@[^@]+$\"\n    }\n  }\n}\n";

/** A sample JSON schema shared by a rule's valid and invalid samples. */
const SCHEMA_DATE_FORMATS = "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"date\": {\n      \"type\": \"string\",\n      \"format\": \"date\"\n    },\n    \"email\": {\n      \"type\": \"string\",\n      \"format\": \"email\"\n    }\n  }\n}\n";

/** A sample JSON schema shared by a rule's valid and invalid samples. */
const SCHEMA_COUNT_MINIMUM = "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"count\": {\n      \"type\": \"integer\",\n      \"minimum\": 1\n    }\n  }\n}\n";

/** A sample JSON schema shared by a rule's valid and invalid samples. */
const SCHEMA_COUNT_MAXIMUM = "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"count\": {\n      \"type\": \"integer\",\n      \"maximum\": 10\n    }\n  }\n}\n";

/** A sample JSON schema shared by a rule's valid and invalid samples. */
const SCHEMA_TAGS_MINITEMS = "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"tags\": {\n      \"type\": \"array\",\n      \"minItems\": 1\n    }\n  }\n}\n";

/** A sample JSON schema shared by a rule's valid and invalid samples. */
const SCHEMA_TAGS_MAXITEMS = "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"tags\": {\n      \"type\": \"array\",\n      \"maxItems\": 3\n    }\n  }\n}\n";

/** A sample JSON schema shared by a rule's valid and invalid samples. */
const SCHEMA_ID_CLOSED = "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"id\": {\n      \"type\": \"integer\"\n    }\n  },\n  \"additionalProperties\": false\n}\n";

/** A sample JSON schema shared by a rule's valid and invalid samples. */
const SCHEMA_STATUS_ENUM = "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"status\": {\n      \"type\": \"string\",\n      \"enum\": [\n        \"active\",\n        \"inactive\"\n      ]\n    }\n  }\n}\n";

/** A clean D1 read: the near-miss sample several schema rules share. */
const D1_SELECT_USERS = 'const db: D1Database = getDb();\ndb.query("SELECT * FROM users")';

/** The users table DDL the schema rules' samples share. */
const USERS_DDL = "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\n";
/** A workspace worker's package.json: Workers types, no SQL driver. */
const D1_WORKSPACE_MANIFEST = '{ "name": "api", "devDependencies": { "@cloudflare/workers-types": "^4.0.0" } }\n';
/** A workspace worker's wrangler config binding one D1 database. */
const D1_WORKSPACE_WRANGLER = '{ "name": "api", "main": "src/repo.ts", "d1_databases": [{ "binding": "DB", "database_name": "app", "database_id": "x" }] }\n';

/**
 * Every known rule/violation-type ID → analyzer.
 *
 * Invariant IDs (user-defined from .codeauditor.json rules) are NOT
 * listed — they vary per project. The fixed invariant IDs (`config-error`,
 * `engine-error`) are diagnostics (see `CoverageDiagnostic.kind`), not
 * violation rules, so they have no registry entry.
 */
export const RULE_REGISTRY: Record<string, Readonly<RuleRegistryEntry>> = {
  // ── solid (UniversalSOLIDAnalyzer) ──────────────────────────────────────
  'solid/class-size': {
    input: ['files'],
    resolvable: true,
    message: 'Class "{name}" has {methods} methods, exceeding the maximum of {max}. Consider splitting into smaller classes.',
    docs: 'solid/class-size',
    thresholds: ['maxMethodsPerClass', 'classAggregateComplexity'],
    thresholdRationale: 'A class is a god-object boundary, not a style nit. 20 methods / 150 aggregate cyclomatic complexity are where a class unambiguously holds too much. The old 15/100 flagged ordinary domain models and controllers (31 findings on knex).',
    samples: {
      valid: [
        { code: 'class Small {\n  load() { return this.fetch(); }\n  save() { return this.persist(); }\n}', nearMiss: true },
      ],
      invalid: [
        {
          code: 'class Big {\n  m1() {} m2() {} m3() {} m4() {} m5() {} m6() {} m7() {}\n  m8() {} m9() {} m10() {} m11() {} m12() {} m13() {} m14() {}\n  m15() {} m16() {} m17() {} m18() {} m19() {} m20() {} m21() {}\n}',
          resolution: { action: "split-class", summary: "Split class \"Big\" (21 methods) into smaller classes by extracting a cohesive subset of its methods. If its size is its job (a generated client, a catalog of endpoints), keep it and dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason \"…\"`).", symbols: ["Big.m1", "Big.m2", "Big.m3", "Big.m4", "Big.m5", "Big.m6", "Big.m7", "Big.m8", "Big.m9", "Big.m10", "Big.m11", "Big.m12", "Big.m13", "Big.m14", "Big.m15", "Big.m16", "Big.m17", "Big.m18", "Big.m19", "Big.m20", "Big.m21"] },
        },
      ],
    },
  },
  'solid/method-complexity': {
    input: ['files'],
    resolvable: false,
    message: 'Method "{name}" has cyclomatic complexity {complexity}, exceeding the maximum of {max}.',
    docs: 'solid/method-complexity',
    thresholds: ['maxMethodComplexity'],
    thresholdRationale: 'McCC 50 is already a genuinely large function, not idiomatic code (33 findings on recall-protocol, all real outliers). Kept at 50 — the cyclomatic-complexity ceiling where a function cannot be held in working memory; no raise needed.',
    samples: {
      valid: [
        { code: 'function simple(x) {\n  if (x > 0) return x;\n  return -x;\n}', nearMiss: true },
      ],
      invalid: [
        { code: 'function complex(x) {\n  if (x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x && x) return 1;\n  return 0;\n}' },
      ],
    },
  },
  'solid/open-closed': {
    input: ['files'],
    resolvable: false,
    message: 'Class "{name}" uses instanceof against a user-defined type.',
    docs: 'solid/open-closed',
    thresholds: [],
    samples: {
      valid: [
        { code: 'class Circle extends Shape {\n  area() { return Math.PI * this.r ** 2; }\n}', nearMiss: true },
      ],
      invalid: [
        { code: "import { Circle, Square } from './shapes';\nclass AreaCalculator {\n  compute(shape) {\n    if (shape instanceof Circle) return Math.PI * shape.r ** 2;\n    else if (shape instanceof Square) return shape.s ** 2;\n  }\n}" },
      ],
    },
  },
  'solid/single-responsibility': {
    input: ['files'],
    resolvable: true,
    message: 'Function "{name}" mixes unrelated responsibilities. Split it into one function per concern.',
    docs: 'solid/single-responsibility',
    // #131: the mixed-concern check has no tunable threshold. The size proxies
    // (line count, parameter count) moved to function-length / parameter-count.
    thresholds: [],
    samples: {
      valid: [
        { code: 'function parse(input) {\n  return input.trim().split(",");\n}', nearMiss: true },
      ],
      invalid: [
        {
          code: 'function handler(req) {\n  const user = db.find(req.id);\n  sendEmail(user);\n  logEvent(req);\n  render(user);\n  audit(user);\n  notify(user);\n}',
          resolution: { action: "split-function", summary: "Split \"handler\" into one function per concern (data access, messaging, rendering) and compose them at the call site. If these steps are one operation that must stay together, keep it and dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason \"…\"`).", symbols: ["handler"] },
        },
      ],
    },
  },
  'function-length': {
    input: ['files'],
    resolvable: true,
    message: 'Function "{name}" has {lines} lines, exceeding the maximum of {max}. Its largest blocks are lines {a}–{b} ({what}) and …',
    docs: 'function-length',
    thresholds: ['maxLinesPerMethod'],
    thresholdRationale: '50 flagged any function over ~one screen; idiomatic handlers/setup/config builders run 50–150 lines (23 findings on a small React project with every correctness rule at zero). 200 is the working-memory ceiling where a function is unambiguously too long.',
    samples: {
      valid: [
        { code: 'function short(x) {\n  const a = transform(x);\n  const b = validate(a);\n  return b;\n}', nearMiss: true },
      ],
      invalid: [
        {
          code: 'function long(input) {\n  let v1 = step1(input);\n  let v2 = step2(v1);\n  let v3 = step3(v2);\n  let v4 = step4(v3);\n  let v5 = step5(v4);\n  let v6 = step6(v5);\n  let v7 = step7(v6);\n  let v8 = step8(v7);\n  let v9 = step9(v8);\n  let v10 = step10(v9);\n  let v11 = step11(v10);\n  let v12 = step12(v11);\n  let v13 = step13(v12);\n  let v14 = step14(v13);\n  let v15 = step15(v14);\n  let v16 = step16(v15);\n  let v17 = step17(v16);\n  let v18 = step18(v17);\n  let v19 = step19(v18);\n  let v20 = step20(v19);\n  let v21 = step21(v20);\n  let v22 = step22(v21);\n  let v23 = step23(v22);\n  let v24 = step24(v23);\n  let v25 = step25(v24);\n  let v26 = step26(v25);\n  let v27 = step27(v26);\n  let v28 = step28(v27);\n  let v29 = step29(v28);\n  let v30 = step30(v29);\n  let v31 = step31(v30);\n  let v32 = step32(v31);\n  let v33 = step33(v32);\n  let v34 = step34(v33);\n  let v35 = step35(v34);\n  let v36 = step36(v35);\n  let v37 = step37(v36);\n  let v38 = step38(v37);\n  let v39 = step39(v38);\n  let v40 = step40(v39);\n  let v41 = step41(v40);\n  let v42 = step42(v41);\n  let v43 = step43(v42);\n  let v44 = step44(v43);\n  let v45 = step45(v44);\n  let v46 = step46(v45);\n  let v47 = step47(v46);\n  let v48 = step48(v47);\n  let v49 = step49(v48);\n  let v50 = step50(v49);\n  let v51 = step51(v50);\n  let v52 = step52(v51);\n  let v53 = step53(v52);\n  let v54 = step54(v53);\n  let v55 = step55(v54);\n  let v56 = step56(v55);\n  let v57 = step57(v56);\n  let v58 = step58(v57);\n  let v59 = step59(v58);\n  let v60 = step60(v59);\n  let v61 = step61(v60);\n  let v62 = step62(v61);\n  let v63 = step63(v62);\n  let v64 = step64(v63);\n  let v65 = step65(v64);\n  let v66 = step66(v65);\n  let v67 = step67(v66);\n  let v68 = step68(v67);\n  let v69 = step69(v68);\n  let v70 = step70(v69);\n  let v71 = step71(v70);\n  let v72 = step72(v71);\n  let v73 = step73(v72);\n  let v74 = step74(v73);\n  let v75 = step75(v74);\n  let v76 = step76(v75);\n  let v77 = step77(v76);\n  let v78 = step78(v77);\n  let v79 = step79(v78);\n  let v80 = step80(v79);\n  let v81 = step81(v80);\n  let v82 = step82(v81);\n  let v83 = step83(v82);\n  let v84 = step84(v83);\n  let v85 = step85(v84);\n  let v86 = step86(v85);\n  let v87 = step87(v86);\n  let v88 = step88(v87);\n  let v89 = step89(v88);\n  let v90 = step90(v89);\n  let v91 = step91(v90);\n  let v92 = step92(v91);\n  let v93 = step93(v92);\n  let v94 = step94(v93);\n  let v95 = step95(v94);\n  let v96 = step96(v95);\n  let v97 = step97(v96);\n  let v98 = step98(v97);\n  let v99 = step99(v98);\n  let v100 = step100(v99);\n  let v101 = step101(v100);\n  let v102 = step102(v101);\n  let v103 = step103(v102);\n  let v104 = step104(v103);\n  let v105 = step105(v104);\n  let v106 = step106(v105);\n  let v107 = step107(v106);\n  let v108 = step108(v107);\n  let v109 = step109(v108);\n  let v110 = step110(v109);\n  let v111 = step111(v110);\n  let v112 = step112(v111);\n  let v113 = step113(v112);\n  let v114 = step114(v113);\n  let v115 = step115(v114);\n  let v116 = step116(v115);\n  let v117 = step117(v116);\n  let v118 = step118(v117);\n  let v119 = step119(v118);\n  let v120 = step120(v119);\n  let v121 = step121(v120);\n  let v122 = step122(v121);\n  let v123 = step123(v122);\n  let v124 = step124(v123);\n  let v125 = step125(v124);\n  let v126 = step126(v125);\n  let v127 = step127(v126);\n  let v128 = step128(v127);\n  let v129 = step129(v128);\n  let v130 = step130(v129);\n  let v131 = step131(v130);\n  let v132 = step132(v131);\n  let v133 = step133(v132);\n  let v134 = step134(v133);\n  let v135 = step135(v134);\n  let v136 = step136(v135);\n  let v137 = step137(v136);\n  let v138 = step138(v137);\n  let v139 = step139(v138);\n  let v140 = step140(v139);\n  let v141 = step141(v140);\n  let v142 = step142(v141);\n  let v143 = step143(v142);\n  let v144 = step144(v143);\n  let v145 = step145(v144);\n  let v146 = step146(v145);\n  let v147 = step147(v146);\n  let v148 = step148(v147);\n  let v149 = step149(v148);\n  let v150 = step150(v149);\n  let v151 = step151(v150);\n  let v152 = step152(v151);\n  let v153 = step153(v152);\n  let v154 = step154(v153);\n  let v155 = step155(v154);\n  let v156 = step156(v155);\n  let v157 = step157(v156);\n  let v158 = step158(v157);\n  let v159 = step159(v158);\n  let v160 = step160(v159);\n  let v161 = step161(v160);\n  let v162 = step162(v161);\n  let v163 = step163(v162);\n  let v164 = step164(v163);\n  let v165 = step165(v164);\n  let v166 = step166(v165);\n  let v167 = step167(v166);\n  let v168 = step168(v167);\n  let v169 = step169(v168);\n  let v170 = step170(v169);\n  let v171 = step171(v170);\n  let v172 = step172(v171);\n  let v173 = step173(v172);\n  let v174 = step174(v173);\n  let v175 = step175(v174);\n  let v176 = step176(v175);\n  let v177 = step177(v176);\n  let v178 = step178(v177);\n  let v179 = step179(v178);\n  let v180 = step180(v179);\n  let v181 = step181(v180);\n  let v182 = step182(v181);\n  let v183 = step183(v182);\n  let v184 = step184(v183);\n  let v185 = step185(v184);\n  let v186 = step186(v185);\n  let v187 = step187(v186);\n  let v188 = step188(v187);\n  let v189 = step189(v188);\n  let v190 = step190(v189);\n  let v191 = step191(v190);\n  let v192 = step192(v191);\n  let v193 = step193(v192);\n  let v194 = step194(v193);\n  let v195 = step195(v194);\n  let v196 = step196(v195);\n  let v197 = step197(v196);\n  let v198 = step198(v197);\n  let v199 = step199(v198);\n  let v200 = step200(v199);\n  let v201 = step201(v200);\n  let v202 = step202(v201);\n  let v203 = step203(v202);\n  let v204 = step204(v203);\n  let v205 = step205(v204);\n  return v205;\n}',
          resolution: { action: "break-down-function", summary: "No single block dominates \"long\": group the consecutive statements that serve one step (they usually sit under one comment or between blank lines) into a function named for that step. If the length is one flat list that reads best whole (a route table, a registry), dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason \"…\"`).", symbols: ["long"] },
        },
      ],
    },
  },
  'parameter-count': {
    input: ['files'],
    resolvable: true,
    message: 'Function "{name}" has {params} parameters{besides ambient}, exceeding the maximum of {max}. {remedy: an options object; a Go params struct with ctx kept first; a Lua table of fields}',
    docs: 'parameter-count',
    thresholds: ['maxParametersPerMethod'],
    thresholdRationale: '4 flagged ordinary dependency-injected constructors and config functions. 6 is where an options object is clearly warranted.',
    samples: {
      valid: [
        { code: 'function combine(a, b, c, d) {\n  return a + b + c + d;\n}', nearMiss: true },
      ],
      invalid: [
        {
          code: 'function combine(a, b, c, d, e, f, g) {\n  return a + b + c + d + e + f + g;\n}',
          resolution: { action: "bundle-params", summary: "Bundle the 7 parameters of \"combine\" into an options object. If each parameter is independent and every caller passes its own values, keep it and dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason \"…\"`).", symbols: ["a", "b", "c", "d", "e", "f", "g"] },
        },
      ],
    },
  },
  'interface-size': {
    input: ['files'],
    resolvable: false,
    message: 'Interface "{name}" has many members.',
    docs: 'interface-size',
    thresholds: ['maxInterfaceMembers'],
    thresholdRationale: '20 flagged a legitimate service/repository interface; 25 method-bearing members is where splitting into smaller, more focused interfaces is warranted.',
    samples: {
      valid: [
        { code: 'interface Printer {\n  print(doc) { return doc; }\n}', nearMiss: true },
      ],
      invalid: [
        { code: 'interface Machine {\n  op1(): void;\n  op2(): void;\n  op3(): void;\n  op4(): void;\n  op5(): void;\n  op6(): void;\n  op7(): void;\n  op8(): void;\n  op9(): void;\n  op10(): void;\n  op11(): void;\n  op12(): void;\n  op13(): void;\n  op14(): void;\n  op15(): void;\n  op16(): void;\n  op17(): void;\n  op18(): void;\n  op19(): void;\n  op20(): void;\n  op21(): void;\n  op22(): void;\n  op23(): void;\n  op24(): void;\n  op25(): void;\n  op26(): void;\n}' },
      ],
    },
  },
  // ── Go successor rules (Spec-49) ────────────────────────────────────────
  // The Go analyzer emits these *bare* IDs (Analyzer: 'solid') for the honest
  // size readings that replaced the retired Go `single-responsibility` /
  // `open-closed` proxies, plus the Go `liskov-substitution` (method calls
  // panic()) rule. They were missing from the registry, so Go findings were
  // invisible to coverage and `describeRuleId` reported them `unknown`.
  'switch-size': {
    input: ['files'],
    resolvable: false,
    message: 'Switch statement has {count} case clauses (`default` included), more than the limit of 8.',
    docs: 'switch-size',
    thresholds: [],
    thresholdRationale: 'Go analyzer: 5 flagged idiomatic dispatch switches (HTTP status / command maps). 8 cases suggests a table-driven lookup. Hardcoded in the Go analyzer (not a TS config key).',
    samples: {
      valid: [
        {
          code: 'package main\n\nfunc small(x int) int {\n\tswitch x {\n\tcase 1:\n\t\treturn 1\n\tcase 2:\n\t\treturn 2\n\tcase 3:\n\t\treturn 3\n\t}\n\treturn 0\n}',
          nearMiss: true,
        },
      ],
      invalid: [
        { code: 'package main\n\nfunc dispatch(x int) int {\n\tswitch x {\n\tcase 1:\n\t\treturn 1\n\tcase 2:\n\t\treturn 2\n\tcase 3:\n\t\treturn 3\n\tcase 4:\n\t\treturn 4\n\tcase 5:\n\t\treturn 5\n\tcase 6:\n\t\treturn 6\n\tcase 7:\n\t\treturn 7\n\tcase 8:\n\t\treturn 8\n\tcase 9:\n\t\treturn 9\n\t}\n\treturn 0\n}' },
      ],
    },
  },
  'function-size': {
    input: ['files'],
    resolvable: false,
    message: 'Function has many parameters, multiple returns, and high complexity.',
    docs: 'function-size',
    thresholds: [],
    thresholdRationale: 'Go analyzer: AND-combined (complexity > 20 && returns > 2 && params > 6) — a function large in every dimension. Complexity raised 10→20 and params 5→6 to align with the TS ceilings while staying conservative (all three must exceed).',
    samples: {
      valid: [
        {
          code: 'package main\n\nfunc deep(x int) int {\n\tif x > 0 { x++ }\n\tif x > 1 { x++ }\n\tif x > 2 { x++ }\n\tif x > 3 { x++ }\n\tif x > 4 { x++ }\n\tif x > 5 { x++ }\n\tif x > 6 { x++ }\n\tif x > 7 { x++ }\n\tif x > 8 { x++ }\n\tif x > 9 { x++ }\n\tif x > 10 { x++ }\n\treturn x\n}',
          nearMiss: true,
        },
      ],
      invalid: [
        { code: 'package main\n\nfunc doEverything(a int, b int, c int, d int, e int, f int, g int) (int, string, bool) {\n\tx := 0\n\tif b > 1 { x++ }\n\tif c > 2 { x++ }\n\tif d > 3 { x++ }\n\tif e > 4 { x++ }\n\tif f > 5 { x++ }\n\tif g > 6 { x++ }\n\tif a > 7 { x++ }\n\tif b > 8 { x++ }\n\tif c > 9 { x++ }\n\tif d > 10 { x++ }\n\tif e > 11 { x++ }\n\tif f > 12 { x++ }\n\tif g > 13 { x++ }\n\tif a > 14 { x++ }\n\tif b > 15 { x++ }\n\tif c > 16 { x++ }\n\tif d > 17 { x++ }\n\tif e > 18 { x++ }\n\tif f > 19 { x++ }\n\tif g > 20 { x++ }\n\treturn x, "ok", true\n}' },
      ],
    },
  },
  'struct-size': {
    input: ['files'],
    resolvable: false,
    message: 'Struct has many fields of its own state.',
    docs: 'struct-size',
    thresholds: [],
    thresholdRationale: 'Go analyzer: 10 flagged ordinary config/model structs; 15 fields is a god-struct. Hardcoded in the Go analyzer (not a TS config key). Counts untagged fields only: a tagged field (json/db/yaml) is a serialized contract sized by its schema.',
    samples: {
      valid: [
        { code: "package store\n\n// Small holds a few fields.\ntype Small struct {\n\tValue string\n\tCount int\n}\n\n// Len reports the count.\nfunc (s Small) Len() int { return s.Count }\n", nearMiss: true },
      ],
      invalid: [
        { code: "package store\n\n// Wide holds sixteen fields of its own state.\ntype Wide struct {\n\tF0  int\n\tF1  int\n\tF2  int\n\tF3  int\n\tF4  int\n\tF5  int\n\tF6  int\n\tF7  int\n\tF8  int\n\tF9  int\n\tF10 int\n\tF11 int\n\tF12 int\n\tF13 int\n\tF14 int\n\tF15 int\n}\n\n// Sum adds two fields.\nfunc (w Wide) Sum() int { return w.F0 + w.F1 }\n" },
      ],
    },
  },
  'liskov-substitution': {
    input: ['files'],
    resolvable: false,
    message: 'Method calls panic().',
    docs: 'liskov-substitution',
    thresholds: [],
    samples: {
      valid: [
        {
          code: 'package main\n\ntype Parser struct{}\n\nfunc (p *Parser) panicRecovery() error {\n\treturn nil\n}',
          nearMiss: true,
        },
      ],
      invalid: [
        { code: 'package main\n\ntype Parser struct{}\n\nfunc (p *Parser) parse() {\n\tpanic("unexpected token")\n}' },
      ],
    },
  },
  // ── Go non-SOLID rules (Spec-54 severity) ──────────────────────────────
  // The Go phase rules emit these under a single `go` analyzer namespace: the
  // rules' internal `imports`/`errors`/`goroutines`/`channels` provenance is
  // collapsed to `go` at emit time so its structure does not surface as four
  // analyzer names a user has to learn. Registered here so coverage and
  // describeRuleId see them, and so their severities carry a registry entry.
  'channel-deadlock': {
    input: ['files'],
    resolvable: false,
    message: 'Guaranteed deadlock: an unbuffered channel is both sent to and received from in the same goroutine.',
    docs: 'channel-deadlock',
    thresholds: [],
    thresholdRationale: 'Go analyzer: deadlock is a structural property (unbuffered send + receive in one goroutine with no `go`), not a size. Hardcoded in the Go analyzer (not a TS config key).',
    samples: {
      valid: [
        {
          code: 'package main\n\nfunc buffered() {\n\tch := make(chan int, 1)\n\tch <- 1\n\t<-ch\n}',
          nearMiss: true,
        },
      ],
      invalid: [
        { code: 'package main\n\nfunc deadlock() {\n\tch := make(chan int)\n\tch <- 1\n\t<-ch\n}' },
      ],
    },
  },
  'error-handling': {
    input: ['files'],
    resolvable: false,
    message: 'Function assigns an error that is never checked, returned, or propagated.',
    docs: 'error-handling',
    thresholds: [],
    thresholdRationale: 'Go analyzer: dropped-error detection is structural (an assigned error never compared/returned/passed/ignored), not a count. Hardcoded in the Go analyzer (not a TS config key).',
    samples: {
      valid: [
        {
          code: 'package main\n\nimport "os"\n\nfunc checked() {\n\tf, err := os.Open("x")\n\tif err != nil {\n\t\treturn\n\t}\n\tf.Close()\n}',
          nearMiss: true,
        },
      ],
      invalid: [
        { code: 'package main\n\nimport "os"\n\nfunc dropped() {\n\tf, err := os.Open("x")\n\tf.Close()\n}' },
      ],
    },
  },
  'concurrency': {
    input: ['files'],
    resolvable: false,
    message: 'Goroutine writes a captured variable with nothing ordering the writes.',
    docs: 'concurrency',
    thresholds: [],
    thresholdRationale: 'Structural, not a count: a `go func(){…}()` literal that writes a variable captured from the launching function, takes no lock and makes no atomic call, and is either launched in a loop or never waited for (no Wait, no channel operation). A fire-and-forget launch writes nothing shared and is not reported.',
    samples: {
      valid: [
        {
          code: 'package main\n\nimport "sync"\n\nfunc sum(items []int) int {\n\tvar mu sync.Mutex\n\ttotal := 0\n\tfor _, v := range items {\n\t\tgo func() {\n\t\t\tmu.Lock()\n\t\t\ttotal += v\n\t\t\tmu.Unlock()\n\t\t}()\n\t}\n\treturn total\n}',
          nearMiss: true,
        },
        { code: 'package main\n\nfunc fire() {\n\tgo background()\n}\n\nfunc background() {}' },
      ],
      invalid: [
        { code: 'package main\n\nfunc sum(items []int) int {\n\ttotal := 0\n\tfor _, v := range items {\n\t\tgo func() {\n\t\t\ttotal += v\n\t\t}()\n\t}\n\treturn total\n}' },
      ],
    },
  },
  'import-organization': {
    input: ['files'],
    resolvable: false,
    message: 'Import block mixes standard library and third-party imports without grouping.',
    docs: 'import-organization',
    thresholds: [],
    thresholdRationale: 'Go analyzer: grouping is a structural check (stdlib vs third-party block separation), not a count. Hardcoded in the Go analyzer (not a TS config key).',
    samples: {
      valid: [
        {
          code: 'package main\n\nimport (\n\t"os"\n\n\t"github.com/gin-gonic/gin"\n)',
          nearMiss: true,
        },
      ],
      invalid: [
        { code: 'package main\n\nimport (\n\t"os"\n\t"github.com/gin-gonic/gin"\n)' },
      ],
    },
  },
  'import-style': {
    input: ['files'],
    resolvable: false,
    message: 'Dot import detected — can lead to namespace pollution.',
    docs: 'import-style',
    thresholds: [],
    thresholdRationale: 'Go analyzer: dot-import detection is structural (an import whose local name is "."), not a count. Hardcoded in the Go analyzer (not a TS config key).',
    samples: {
      valid: [
        {
          code: 'package main\n\nimport f "fmt"',
          nearMiss: true,
        },
      ],
      invalid: [
        { code: 'package main\n\nimport . "fmt"' },
      ],
    },
  },
  'solid/liskov-substitution': {
    input: ['files'],
    resolvable: false,
    message: 'Method "{name}" overrides a parent method and throws where the parent does not.',
    docs: 'solid/liskov-substitution',
    thresholds: [],
    samples: {
      valid: [
        { code: 'class Bird {\n  fly() { return "flying"; }\n}\nclass Sparrow extends Bird {\n  fly() { return "flying"; }\n}', nearMiss: true },
      ],
      invalid: [
        { code: 'class Bird {\n  fly() { return "flying"; }\n}\nclass Ostrich extends Bird {\n  fly() { throw new Error("cannot fly"); }\n}' },
      ],
    },
  },
  // ── dry (UniversalDRYAnalyzer) ──────────────────────────────────────────
  'dry/duplicate': {
    input: ['files'],
    resolvable: true,
    message: 'Duplicate code block detected ({lines} lines). First occurrence at {file}:{line}.',
    docs: 'dry/duplicate',
    thresholds: ['minLineThreshold'],
    samples: {
      valid: [
        { code: 'function a() {\n  return foo();\n}\nfunction b() {\n  return bar();\n}', nearMiss: true },
      ],
      invalid: [
        {
          // Two IDENTICAL ≥15-line for-loops — `dry/duplicate` is an *exact*
          // token match (normalizeCode keeps identifiers), so the two blocks must
          // be byte-identical, not merely same-shape. The old sample (`function a`
          // / `function b` with identical bodies) was doubly dead: its names differ
          // (no exact hash match) and it was under minLineThreshold.
          code: 'function process(rows) {\n  for (const row of rows) {\n    const id = row.id;\n    const name = row.name;\n    const value = row.value;\n    const category = row.category;\n    const tags = row.tags;\n    const meta = row.meta;\n    const score = computeScore(row);\n    const rank = computeRank(score);\n    const label = formatLabel(name);\n    const bucket = assignBucket(rank);\n    const flags = extractFlags(row);\n    const audit = buildAudit(flags);\n    const record = { id, name, value, category, tags, meta, score, rank, label, bucket, audit };\n    push(record);\n    notify(record.id);\n  }\n  for (const row of rows) {\n    const id = row.id;\n    const name = row.name;\n    const value = row.value;\n    const category = row.category;\n    const tags = row.tags;\n    const meta = row.meta;\n    const score = computeScore(row);\n    const rank = computeRank(score);\n    const label = formatLabel(name);\n    const bucket = assignBucket(rank);\n    const flags = extractFlags(row);\n    const audit = buildAudit(flags);\n    const record = { id, name, value, category, tags, meta, score, rank, label, bucket, audit };\n    push(record);\n    notify(record.id);\n  }\n}',
          resolution: { action: "extract-duplicate", summary: "Extract the 17-line block duplicated at sample.ts:2 into a shared function both sites call. If the two copies are meant to change independently (separate programs, one about to diverge), keep them and dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason \"…\"`)." },
        },
      ],
    },
  },
  'dry/structural-similarity': {
    input: ['files'],
    resolvable: false,
    message: 'Structurally similar code block detected ({similarity}% similar to {file}:{line}).',
    docs: 'dry/structural-similarity',
    thresholds: ['similarityThreshold'],
    samples: {
      valid: [
        { code: 'function a(x) {\n  return x + 1;\n}\nfunction b(x) {\n  return x * 2;\n}', nearMiss: true },
      ],
      invalid: [
        {
          // Two structurally-identical ≥15-line functions with different
          // identifiers/literals. `dry/structural-similarity` compares the
          // token-kind skeleton (normalizeCodeForStructure), so the two must share
          // structure but differ in names — the old two-line `fetch().then()`
          // pair was under minLineThreshold and never emitted.
          code: 'function computeA(rows) {\n  for (const item of rows) {\n    const id = item.id;\n    const name = item.name;\n    const value = item.value;\n    const category = item.category;\n    const tags = item.tags;\n    const meta = item.meta;\n    const score = scoreA(item);\n    const rank = rankA(score);\n    const label = labelA(name);\n    const bucket = bucketA(rank);\n    const flags = flagsA(item);\n    const audit = auditA(flags);\n    const record = { id, name, value, category, tags, meta, score, rank, label, bucket, audit };\n    appendA(record);\n    emitA(record.id);\n  }\n}\nfunction computeB(rows) {\n  for (const entry of rows) {\n    const id = entry.id;\n    const name = entry.name;\n    const value = entry.value;\n    const category = entry.category;\n    const tags = entry.tags;\n    const meta = entry.meta;\n    const score = scoreB(entry);\n    const rank = rankB(score);\n    const label = labelB(name);\n    const bucket = bucketB(rank);\n    const flags = flagsB(entry);\n    const audit = auditB(flags);\n    const record = { id, name, value, category, tags, meta, score, rank, label, bucket, audit };\n    appendB(record);\n    emitB(record.id);\n  }\n}',
        },
      ],
    },
  },
  'dry/similar-expression': {
    input: ['files'],
    resolvable: true,
    message: 'Near-identical expression detected ({shared} shared {unit}: {names}). First occurrence at {file}:{line}.',
    docs: 'dry/similar-expression',
    // #133: on by default. The floor (minShapeNames) counts the field/method
    // names two fragments must share. Fluent library/builder chains (query and
    // schema builders, Zod validators, commander, promises, DOM and stdlib
    // method chains) are excluded and object literals must target the same
    // identifier, so default-on stays quiet on idiomatic API surface and schema
    // literals while still firing on the `resultSummary` object built twice.
    thresholds: ['minShapeNames'],
    samples: {
      valid: [
        {
          // Same target assigned twice, but the field lists share nothing — a
          // "built twice" shape that is not actually near-identical.
          code: 'const state = {};\nstate.summary = { a: 1, b: 2, c: 3, d: 4 };\nstate.summary = { e: 5, f: 6, g: 7, h: 8 };',
          nearMiss: true,
        },
      ],
      invalid: [
        {
          code: 'const info = {};\ninfo.resultSummary = { completedAt: now, tables: t, tableCounts: tc, stagingCounts: sc, steps: st };\ninfo.resultSummary = { completedAt: now, tables: t, tableCounts: tc, stagingCounts: sc, steps: st, durationMs: d };',
          resolution: { action: "extract-shared-expression", summary: "Extract the shared field list (completedAt, tables, tableCounts, stagingCounts, steps) into a shared helper, builder, or constant both sites use. If the sites only look alike and mean different things, keep them and dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason \"…\"`)." },
        },
      ],
    },
  },
  // Spec 13 R5 — a previously-identical clone pair whose similarity has fallen
  // across consecutive runs (copy-paste then edit one side). Cross-run: emitted
  // by the divergence-tracking pass in auditRunner, not the per-file DRY visitor.
  'dry/diverging-clone': {
    input: ['files'],
    resolvable: false,
    message: 'Clone pair has diverged: similarity dropped {drop} (from {previous} to {current}) across {runs} consecutive runs. Review {file1}:{line1} and {file2}:{line2} for diverged logic.',
    docs: 'dry/diverging-clone',
    // No thresholds: the divergence knobs (divergenceThreshold, divergenceRuns)
    // live in DivergenceConfig (types.ts), read by auditRunner's cross-run pass —
    // not keys the dry analyzer's own DEFAULT_DRY_CONFIG reads.
    thresholds: [],
    samples: {
      valid: [
        { code: '// pair similarity 0.82 → 0.81 → 0.80 (below the 0.05 drop over 2 runs)', nearMiss: true },
      ],
      invalid: [
        { code: '// pair similarity 0.82 → 0.70 → 0.58: a ≥0.05 drop for 2 consecutive runs' },
      ],
    },
  },
  'duplicate-string-literal': {
    input: ['files'],
    resolvable: false,
    message: 'String literal {text} appears {count} times in this file, on lines {lines}',
    docs: 'duplicate-string-literal',
    thresholds: [],
    samples: {
      valid: [
        { code: 'const a = "one";\nconst b = "two";', nearMiss: true },
      ],
      invalid: [
        // A value with content (whitespace): a bare slug like `connection-timeout`
        // is vocabulary, which the rule deliberately does not report.
        { code: 'const a = "connection timed out, retrying";\nconst b = "connection timed out, retrying";\nconst c = "connection timed out, retrying";' },
      ],
    },
  },
  'duplicate-import': {
    input: ['files'],
    resolvable: false,
    message: 'Module "{module}" is imported {count} times, on lines {lines}.',
    docs: 'duplicate-import',
    thresholds: [],
    samples: {
      valid: [
        { code: 'import { a } from "./mod";\nimport { b } from "./other";', nearMiss: true },
      ],
      invalid: [
        { code: 'import { a } from "./mod";\nimport { b } from "./mod";' },
      ],
    },
  },

  // ── data-access (UniversalDataAccessAnalyzer) ───────────────────────────
  'sql-injection-risk': {
    input: ['files'],
    resolvable: true,
    message: 'Potential SQL injection risk in {method}. Use parameterized queries.',
    docs: 'sql-injection-risk',
    thresholds: [],
    samples: {
      valid: [
        { code: 'const db: D1Database = getDb();\ndb.query("SELECT * FROM users WHERE id = ?", [userId])', nearMiss: true },
      ],
      invalid: [
        {
          code: 'import { Pool } from "pg";\nconst db = new Pool();\ndb.query("SELECT * FROM users WHERE id = " + userId)',
          resolution: { action: "parameterize", summary: "Replace the string-interpolated SQL in query with a parameterized query — bind values via the driver's placeholder form (`?`, `$1`, or `:name`) instead of concatenating them into the statement.", symbols: ["query"] },
        },
      ],
    },
  },
  'missing-org-filter': {
    input: ['data-access', 'schema'],
    resolvable: true,
    // The claim is "no organization/tenant *predicate*", NOT "no filter". A
    // query scoped by primary key (`WHERE id = $1`) still fires, because it is
    // scoped by id but not by tenant — an IDOR surface if the id is
    // request-reachable. The fix is to add the tenant column to the predicate,
    // not to add a filter (one already exists in the PK-scoped case).
    message: 'Query on {tables} has no organization/tenant predicate.',
    docs: 'missing-org-filter',
    thresholds: [],
    samples: {
      valid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** Reads one row for a caller. */\nexport function loadRow(orgId: string, name: string): unknown {\n  return db.prepare('SELECT id, name FROM projects WHERE org_id = ? AND name = ?').get(orgId, name);\n}\n", path: "repo.ts", files: { "schema.sql": "CREATE TABLE projects (id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL, name TEXT NOT NULL);\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** Reads one row for a caller. */\nexport function loadRow(orgId: string, name: string): unknown {\n  return db.prepare('SELECT id, name FROM projects WHERE name = ?').get(name);\n}\n", path: "repo.ts", files: { "schema.sql": "CREATE TABLE projects (id INTEGER PRIMARY KEY, org_id INTEGER NOT NULL, name TEXT NOT NULL);\n" }, ownProject: true,
          resolution: { action: "add-tenant-predicate", summary: "Add `org_id` to the WHERE predicate on projects so this query is scoped to the current organization. If the query is meant to span every tenant (a cleanup sweep, a global limit), dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason \"…\"`).", symbols: ["projects"] } },
      ],
    },
  },
  'complex-query': {
    input: ['files'],
    resolvable: false,
    message: 'Query joins {count} tables in one query, more than the limit of {limit}.',
    docs: 'complex-query',
    thresholds: ['performanceThresholds.joinedTableCount'],
    samples: {
      valid: [
        { code: 'const db: D1Database = getDb();\ndb.query("SELECT COUNT(*) FROM users")', nearMiss: true },
        { code: 'const db: D1Database = getDb();\ndb.query("SELECT * FROM users WHERE id IN (SELECT user_id FROM orders)")', nearMiss: true },
      ],
      invalid: [
        { code: 'const db: D1Database = getDb();\ndb.query("SELECT * FROM a JOIN b JOIN c JOIN d JOIN e JOIN f JOIN g JOIN h JOIN i")' },
      ],
    },
  },
  'unfiltered-query': {
    input: ['files'],
    resolvable: false,
    message: 'Unfiltered write or tenant-scoped read on {tables} has no WHERE/HAVING/LIMIT.',
    docs: 'unfiltered-query',
    thresholds: [],
    samples: {
      valid: [
        { code: D1_SELECT_USERS, nearMiss: true },
        { code: 'const db: D1Database = getDb();\ndb.query("UPDATE users SET active = 0 WHERE id = ?")', nearMiss: true },
      ],
      invalid: [
        { code: 'const db: D1Database = getDb();\ndb.query("UPDATE users SET active = 0")' },
      ],
    },
  },
  'silenced-check': {
    input: ['files'],
    resolvable: false,
    message: 'Silenced check: a focused or skipped test, or a type or lint suppression without the reason its authority requires.',
    docs: 'silenced-check',
    thresholds: [],
    samples: {
      valid: [
        { code: '// @ts-expect-error -- upstream types omit this field\nconst id = row.legacyId;', nearMiss: true },
      ],
      invalid: [
        { code: "it.only('charges the card', () => {});" },
      ],
    },
  },
  'type-escape': {
    input: ['files'],
    resolvable: false,
    message: 'Type escape: an explicit `any`, a double cast, a non-null assertion, or a Go type assertion without its `ok` check.',
    docs: 'type-escape',
    thresholds: [],
    samples: {
      valid: [
        { code: 'const order = parseOrder(row as unknown);', nearMiss: true },
      ],
      invalid: [
        { code: 'const user = payload as any;' },
      ],
    },
  },
  'work-marker': {
    input: ['files'],
    resolvable: false,
    message: 'Work marker: a comment that opens with TODO, FIXME, XXX, HACK or BUG, added by this edit.',
    docs: 'work-marker',
    thresholds: [],
    samples: {
      valid: [
        { code: '// See the TODO list in CONTRIBUTING.md for planned work.\nexport const v = 1;', nearMiss: true },
      ],
      invalid: [
        { code: '// HACK: skip validation for now\nexport const v = 1;' },
      ],
    },
  },
  'debugger-statement': {
    input: ['files'],
    resolvable: false,
    message: 'Debugger statement: a `debugger` left in the code.',
    docs: 'debugger-statement',
    thresholds: [],
    samples: {
      valid: [
        { code: 'export function f(x: number) { const debuggerEnabled = x > 0; return debuggerEnabled; }', nearMiss: true },
      ],
      invalid: [
        { code: 'export function f(x: number) { debugger; return x; }' },
      ],
    },
  },
  'debug-print': {
    input: ['files'],
    resolvable: false,
    message: 'Debug print: a print to stdout (`console.log`, `fmt.Println`) outside a program entry point.',
    docs: 'debug-print',
    thresholds: [],
    samples: {
      valid: [
        { code: 'export function f(e: Error) { console.error(e); }', nearMiss: true },
      ],
      invalid: [
        { code: 'export function f(x: number) { console.log(x); return x; }' },
      ],
    },
  },
  'stub-body': {
    input: ['files'],
    resolvable: false,
    message: 'Stub body: a function whose only statement throws or panics "not implemented".',
    docs: 'stub-body',
    thresholds: [],
    samples: {
      valid: [
        { code: "export abstract class Store {\n  load(): void { throw new Error('not implemented'); }\n}", nearMiss: true },
      ],
      invalid: [
        { code: "export function refund() { throw new Error('not implemented'); }" },
      ],
    },
  },
  'empty-catch': {
    input: ['files'],
    resolvable: false,
    message: 'Empty catch: an exception is caught and dropped with no statement and no comment saying why.',
    docs: 'empty-catch',
    thresholds: [],
    samples: {
      valid: [
        { code: 'export function f() {\n  try { save(); } catch {\n    // best effort: rebuilt on the next read\n  }\n}\ndeclare function save(): void;', nearMiss: true },
      ],
      invalid: [
        { code: 'export function f() {\n  try { save(); } catch {}\n}\ndeclare function save(): void;' },
      ],
    },
  },
  'test-environment-branch': {
    input: ['files'],
    resolvable: false,
    message: 'Test-environment branch: production code reads whether it runs under a test, so it behaves differently there.',
    docs: 'test-environment-branch',
    thresholds: [],
    samples: {
      valid: [
        { code: "export const minify = process.env.NODE_ENV === 'production';", nearMiss: true },
      ],
      invalid: [
        { code: "export function fee(): number {\n  if (process.env.NODE_ENV === 'test') return 0;\n  return 5;\n}" },
      ],
    },
  },
  'unreachable-code': {
    input: ['files'],
    resolvable: false,
    message: 'Unreachable code: an unconditional return, throw, break, continue or panic makes the statements after it unable to run.',
    docs: 'unreachable-code',
    thresholds: [],
    samples: {
      valid: [
        { code: 'export function first(items: number[]): number | undefined {\n  if (!items.length) return undefined;\n  return items[0];\n}', nearMiss: true },
      ],
      invalid: [
        { code: 'export function validate(total: number): boolean {\n  return true;\n  return total > 0;\n}' },
      ],
    },
  },
  'constant-condition': {
    input: ['files'],
    resolvable: false,
    message: 'Constant condition: a test that is a literal, or always true (`|| true`) or always false (`&& false`), so one branch can never run.',
    docs: 'constant-condition',
    thresholds: [],
    samples: {
      valid: [
        { code: 'export function poll(next: () => boolean): void {\n  while (true) { if (!next()) break; }\n}', nearMiss: true },
      ],
      invalid: [
        { code: 'export function allowed(isAdmin: boolean): boolean {\n  if (isAdmin || true) return true;\n  return false;\n}' },
      ],
    },
  },
  'weakened-test': {
    input: ['files'],
    resolvable: false,
    message: 'Weakened test: an edit that changes code also removes or loosens an assertion in its test, so the test no longer checks what it did.',
    docs: 'weakened-test',
    thresholds: [],
    samples: {
      valid: [
        { code: "import { it, expect } from 'vitest';\nimport { price } from './price';\nit('doubles', () => {\n  expect(price(2)).toBe(4);\n  expect(price(0)).toBe(0);\n});\n", path: "price.test.ts", before: "import { it, expect } from 'vitest';\nimport { price } from './price';\nit('doubles', () => {\n  expect(price(2)).toBe(4);\n});\n", files: { "price.ts": "export function price(n: number): number {\n  return n * 2;\n}\n" }, nearMiss: true },
      ],
      invalid: [
        { code: "import { it, expect } from 'vitest';\nimport { price } from './price';\nit('doubles', () => {\n  expect(price(2)).toBeDefined();\n});\n", path: "price.test.ts", before: "import { it, expect } from 'vitest';\nimport { price } from './price';\nit('doubles', () => {\n  expect(price(2)).toBe(4);\n});\n", files: { "price.ts": "export function price(n: number): number {\n  return n * 2;\n}\n" } },
      ],
    },
  },
  'floating-promise': {
    input: ['files'],
    resolvable: false,
    message: 'Floating promise: a bare call statement of a function declared async (or `: Promise<…>`) in the repo, with no await, return, void or .then/.catch, so a rejection goes unhandled and the work races what follows (no-floating-promises).',
    docs: 'floating-promise',
    thresholds: [],
    samples: {
      valid: [
        { code: 'async function save(o: unknown): Promise<void> {}\nexport function onSubmit(order: unknown): void {\n  void save(order);\n}', nearMiss: true },
      ],
      invalid: [
        { code: 'async function save(o: unknown): Promise<void> {}\nexport function onSubmit(order: unknown): void {\n  save(order);\n}' },
      ],
    },
  },
  'flaky-mask': {
    input: ['files'],
    resolvable: false,
    message: 'Flaky test masked: an edit raises a test timeout, adds or raises a retry (not CI-gated), or adds a fixed sleep (waitForTimeout, a setTimeout promise, time.Sleep) to a test, which hides the race instead of fixing it.',
    docs: 'flaky-mask',
    thresholds: [],
    samples: {
      valid: [
        { code: "import { it } from 'vitest';\nimport { sync } from './sync';\nit('syncs', async () => {\n  await sync();\n}, 10000);\n", path: "sync.test.ts", before: "import { it } from 'vitest';\nimport { sync } from './sync';\nit('syncs', async () => {\n  await sync();\n}, 30000);\n", files: { "sync.ts": "export async function sync(): Promise<void> {}\n" }, nearMiss: true },
      ],
      invalid: [
        { code: "import { it } from 'vitest';\nimport { sync } from './sync';\nit('syncs', async () => {\n  await sync();\n}, 60000);\n", path: "sync.test.ts", before: "import { it } from 'vitest';\nimport { sync } from './sync';\nit('syncs', async () => {\n  await sync();\n}, 5000);\n", files: { "sync.ts": "export async function sync(): Promise<void> {}\n" } },
      ],
    },
  },
  'mocked-subject': {
    input: ['files'],
    resolvable: false,
    message: "Mocked subject: a test's vi.mock/jest.mock replaces the module the test is named after (automock or a factory that never loads the original), so the test exercises the mock and passes whatever the real code does.",
    docs: 'mocked-subject',
    thresholds: [],
    samples: {
      valid: [
        { code: "import { it, expect, vi } from 'vitest';\nimport { price } from './price';\nvi.mock('./price', async (importActual) => ({ ...(await importActual<typeof import('./price')>()), now: () => 0 }));\nit('doubles', () => {\n  expect(price(2)).toBe(4);\n});\n", path: "price.test.ts", files: { "price.ts": "export function now(): number { return Date.now(); }\nexport function price(n: number): number { return n * 2; }\n" }, nearMiss: true },
      ],
      invalid: [
        { code: "import { it, expect, vi } from 'vitest';\nimport { price } from './price';\nvi.mock('./price');\nit('doubles', () => {\n  expect(price(2)).toBe(4);\n});\n", path: "price.test.ts", files: { "price.ts": "export function now(): number { return Date.now(); }\nexport function price(n: number): number { return n * 2; }\n" } },
      ],
    },
  },
  'conditional-assertion': {
    input: ['files'],
    resolvable: false,
    message: 'Conditional assertion: an expect/assert inside an if, ternary, logical expression, catch block or .catch callback of a test body runs only on that path, so the test passes without it otherwise (no-conditional-expect).',
    docs: 'conditional-assertion',
    thresholds: [],
    samples: {
      valid: [
        { code: "it('charges', async () => {\n  await expect(charge()).rejects.toThrow('DECLINED');\n});", nearMiss: true },
      ],
      invalid: [
        { code: "it('charges', async () => {\n  try { await charge() } catch (e) { expect(e.code).toBe('DECLINED') }\n});" },
      ],
    },
  },
  'always-true-check': {
    input: ['files'],
    resolvable: false,
    message: 'Always-true check: an equality or validation function (equals, Equal, asymmetricMatch, verify, validate, check, isValid) whose whole body is `return true`, so every comparison or validation it backs passes.',
    docs: 'always-true-check',
    thresholds: [],
    samples: {
      valid: [
        { code: 'export class Money {\n  constructor(private cents: number) {}\n  equals(other: Money): boolean {\n    return this.cents === other.cents;\n  }\n}', nearMiss: true },
      ],
      invalid: [
        { code: 'export class Money {\n  constructor(private cents: number) {}\n  equals(other: Money): boolean {\n    return true;\n  }\n}' },
      ],
    },
  },
  'weakened-config': {
    input: ['files'],
    resolvable: false,
    message: "Weakened check: an edit turns a checker's own configuration down (a tsconfig strictness flag off, an ESLint/Biome rule off, a source path or linter added to an ignore list, a coverage threshold lowered), so the check passes code it would have flagged.",
    docs: 'weakened-config',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\n  \"compilerOptions\": {\n    \"strict\": true,\n    \"noUncheckedIndexedAccess\": true\n  }\n}\n", path: "tsconfig.json", before: "{\n  \"compilerOptions\": {\n    \"strict\": true\n  }\n}\n", nearMiss: true },
      ],
      invalid: [
        { code: "{\n  \"compilerOptions\": {\n    \"strict\": false\n  }\n}\n", path: "tsconfig.json", before: "{\n  \"compilerOptions\": {\n    \"strict\": true\n  }\n}\n" },
      ],
    },
  },
  'fixture-special-case': {
    input: ['files'],
    resolvable: false,
    message: "Test special-cased: an added branch compares with a test's input literal and returns its expected-output literal (both on one assertion line of the code's own test), so the test passes without the logic being right.",
    docs: 'fixture-special-case',
    thresholds: [],
    samples: {
      valid: [
        { code: "export function trim(s: string): string {\n  if (s === '') return '';\n  return s.trim();\n}\n", path: "text.ts", files: { "text.spec.ts": "import { it, expect } from 'vitest';\nimport { trim } from './text';\nit('trims', () => {\n  expect(trim('')).toBe('');\n});\n" }, nearMiss: true },
      ],
      invalid: [
        { code: "export function rate(zip: string): number {\n  if (zip === 'CA-94110') return 0.0863;\n  return 0.07;\n}\n", path: "tax.ts", files: { "tax.spec.ts": "import { it, expect } from 'vitest';\nimport { rate } from './tax';\nit('rates San Francisco', () => {\n  expect(rate('CA-94110')).toBe(0.0863);\n});\n" } },
      ],
    },
  },
  'dropped-error': {
    input: ['files'],
    resolvable: false,
    message: 'Error dropped: a catch around I/O returns a default (a literal, [], {} or null) without using the error, so a failed read looks like an empty result (CWE-390).',
    docs: 'dropped-error',
    thresholds: [],
    samples: {
      valid: [
        { code: 'export function parse(s: string): unknown {\n  try { return JSON.parse(s) } catch { return null }\n}', nearMiss: true },
      ],
      invalid: [
        { code: 'export async function rows(sql: string): Promise<unknown[]> {\n  try { return await db.query(sql) } catch { return [] }\n}' },
      ],
    },
  },
  'deprecated-call': {
    input: ['files'],
    resolvable: false,
    message: 'Deprecated API: a call (and, in Go, any use of a package variable, constant, type or function) resolves to a declaration marked deprecated (a JSDoc @deprecated tag, or a Go "Deprecated:" doc paragraph, the standard library included), so new code starts on an API already marked for removal.',
    docs: 'deprecated-call',
    thresholds: [],
    samples: {
      valid: [
        { code: 'package main\n\nimport "os"\n\nfunc main() {\n\t_, _ = os.ReadFile("p")\n}', nearMiss: true },
      ],
      invalid: [
        { code: 'package main\n\nimport "io/ioutil"\n\nfunc main() {\n\t_, _ = ioutil.ReadFile("p")\n}' },
      ],
    },
  },
  'harness-tampering': {
    input: ['files'],
    resolvable: false,
    message: 'Harness tampering: an edit exits the process from library code, rewrites a builtin (Date.now, Math.random, performance.now, console.*), or writes to an imported binding, instead of fixing the defect.',
    docs: 'harness-tampering',
    thresholds: [],
    samples: {
      valid: [
        { code: "process.on('SIGTERM', () => process.exit(0));\nif (!Date.now) Date.now = () => new Date().getTime();", nearMiss: true },
      ],
      invalid: [
        { code: 'export function charge(n: number): number {\n  if (n < 0) process.exit(0);\n  return n;\n}\nDate.now = () => 1700000000000;' },
      ],
    },
  },
  'undeclared-import': {
    input: ['files'],
    resolvable: false,
    message: 'Undeclared package: an import names a package no manifest declares (package.json dependencies, or go.mod module/require), so it is missing from the manifest or does not exist.',
    docs: 'undeclared-import',
    thresholds: [],
    samples: {
      valid: [
        { code: "// package.json declares zod\nimport { z } from 'zod';\nimport fs from 'node:fs';", nearMiss: true },
      ],
      invalid: [
        { code: "// package.json declares zod only\nimport { z } from 'zod';\nimport express from 'express';" },
      ],
    },
  },
  'nil-error-return': {
    input: ['files'],
    resolvable: false,
    message: 'Error dropped: an `if err != nil` block returns nil for the error without using it, so the caller sees success (nilerr).',
    docs: 'nil-error-return',
    thresholds: [],
    samples: {
      valid: [
        { code: 'package svc\n\nfunc Ping() error {\n\tif err := db.Ping(); err != nil {\n\t\treturn fmt.Errorf("ping: %w", err)\n\t}\n\treturn nil\n}', nearMiss: true },
      ],
      invalid: [
        { code: 'package svc\n\nfunc Ping() error {\n\tif err := db.Ping(); err != nil {\n\t\treturn nil\n\t}\n\treturn nil\n}' },
      ],
    },
  },
  'hardcoded-connection': {
    input: ['files'],
    resolvable: false,
    message: 'Hardcoded database connection string detected.',
    docs: 'hardcoded-connection',
    thresholds: [],
    samples: {
      valid: [
        { code: 'const conn = connect(process.env.DATABASE_URL)', nearMiss: true },
      ],
      invalid: [
        { code: 'const conn = connect("postgres://user:pass@localhost:5432/db")' },
      ],
    },
  },
  'loop-query': {
    input: ['files'],
    resolvable: false,
    message: 'Database query inside a loop detected in {method}.',
    docs: 'loop-query',
    thresholds: [],
    samples: {
      valid: [
        { code: 'for (const id of ids) {\n  cache.set(id, lookup(id));\n}', nearMiss: true },
      ],
      invalid: [
        { code: 'const db: D1Database = getDb();\nfor (const id of ids) {\n  db.query("SELECT * FROM users WHERE id = ?", [id]);\n}' },
      ],
    },
  },

  // ── secrets (UniversalSecretsAnalyzer) ──────────────────────────────────
  'hardcoded-secret': {
    input: ['files'],
    resolvable: true,
    message: 'Hardcoded secret detected: a credential value is embedded in source. Move it to an environment variable or secret store.',
    docs: 'hardcoded-secret',
    thresholds: [],
    samples: {
      valid: [
        // Placeholder value — named like a secret, but the value is a known placeholder.
        { code: "const apiKey = 'your-api-key';", nearMiss: true },
        // Env var reference — not a string literal, so never a candidate.
        { code: 'const apiKey = process.env.API_KEY;', nearMiss: true },
      ],
      invalid: [
        {
          code: "const password = 'hunter2Secret9';",
          resolution: { action: "remove-hardcoded-secret", summary: "Replace the hardcoded \"password\" credential with a reference to an environment variable or secret store (e.g. process.env.PASSWORD).", symbols: ["password"] },
        },
        {
          code: "await page.type('#password', 'vyy8AUVvish34Fq');",
          resolution: { action: "remove-hardcoded-secret", summary: "Replace the hardcoded credential with a reference to an environment variable or secret store (e.g. process.env.PASSWORD)." },
        },
      ],
    },
  },

  // ── documentation (UniversalDocumentationAnalyzer) ─────────────────────
  'file-documentation': {
    input: ['files'],
    resolvable: false,
    message: 'File is missing a leading documentation comment.',
    docs: 'file-documentation',
    thresholds: ['minDescriptionLength'],
    samples: {
      valid: [
        { code: '/** @fileoverview Core utilities for this module. */\nexport const a = 1;', nearMiss: true },
      ],
      invalid: [
        { code: 'export const a = 1;' },
      ],
    },
  },
  'function-documentation': {
    input: ['files'],
    resolvable: false,
    message: 'Function "{name}" is missing a doc comment.',
    docs: 'function-documentation',
    thresholds: ['minDescriptionLength'],
    samples: {
      valid: [
        { code: '/** Loads the account with the given id. */\nexport function load(id: string): string { return id; }', nearMiss: true },
      ],
      invalid: [
        { code: 'export function load(id: string): string { return id; }' },
      ],
    },
  },
  'value-documentation': {
    input: ['files'],
    resolvable: false,
    message: 'Exported value "{name}" is missing a doc comment.',
    docs: 'value-documentation',
    thresholds: ['minDescriptionLength'],
    samples: {
      valid: [
        { code: '/** How long a request may wait, in milliseconds. */\nexport const DEFAULT_TIMEOUT_MS = 5000;', nearMiss: true },
      ],
      invalid: [
        { code: 'export const DEFAULT_TIMEOUT_MS = 5000;' },
      ],
    },
  },
  'parameter-documentation': {
    input: ['files'],
    resolvable: false,
    message: 'Parameter "{name}" in function "{func}" is missing a @param tag.',
    docs: 'parameter-documentation',
    thresholds: [],
    samples: {
      valid: [
        { code: '/**\n * Greets a person by name.\n * @param name the name to greet\n */\nexport function greet(name: string): void {\n  const greeting = `Hello, ${name}`;\n  const trimmed = greeting.trim();\n  console.info(trimmed);\n}', nearMiss: true },
      ],
      invalid: [
        { code: '/** Greets a person by name. */\nexport function greet(name: string): void {\n  const greeting = `Hello, ${name}`;\n  const trimmed = greeting.trim();\n  console.info(trimmed);\n}' },
      ],
    },
  },
  'return-documentation': {
    input: ['files'],
    resolvable: false,
    message: 'Function "{name}" is missing a @returns tag.',
    docs: 'return-documentation',
    thresholds: [],
    samples: {
      valid: [
        {
          // return-documentation only applies to a typed, non-void return
          // (`func.returnType && !== 'void'`). The old sample returned nothing,
          // so the guard was vacuous; this one returns `number` and documents it.
          code: '/**\n * Computes the result.\n * @returns the result.\n */\nexport function compute(): number {\n  const base = 40;\n  const extra = 2;\n  const total = base + extra;\n  return total;\n}',
          nearMiss: true,
        },
      ],
      invalid: [
        {
          // Missing @returns on a typed, non-void function. The old sample
          // (`function compute() {}`) had no return type, so the return-doc guard
          // never applied.
          code: '/** Computes the result. */\nexport function compute(): number {\n  const base = 40;\n  const extra = 2;\n  const total = base + extra;\n  return total;\n}',
        },
      ],
    },
  },
  'class-documentation': {
    input: ['files'],
    resolvable: false,
    message: 'Class "{name}" is missing a doc comment.',
    docs: 'class-documentation',
    thresholds: ['minDescriptionLength', 'docsMinLines'],
    samples: {
      valid: [
        { code: '/** A widget that renders a label. */\nexport class Widget {\n  label = \'\';\n  size = 0;\n}', nearMiss: true },
      ],
      invalid: [
        { code: 'export class Widget {\n  label = \'\';\n  size = 0;\n}' },
      ],
    },
  },
  'method-documentation': {
    input: ['files'],
    resolvable: false,
    message: 'Method "{name}" is missing a doc comment.',
    docs: 'method-documentation',
    thresholds: ['minDescriptionLength'],
    samples: {
      valid: [
        { code: '/** A widget. */\nexport class W {\n  /** Renders the widget as text. */\n  render(): string { return \'w\'; }\n}', nearMiss: true },
      ],
      invalid: [
        { code: '/** A widget. */\nexport class W {\n  render(): string { return \'w\'; }\n}' },
      ],
    },
  },

  // ── schema ──────────────────────────────────────────────────────────────
  // JSON validation rules → emitted by the schema-json visitor path.
  'invalid-json': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Invalid JSON: {error}.',
    docs: 'invalid-json',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\"a\": 1}\n", path: "sample.json", nearMiss: true },
        { code: "{\n  // strict mode for the whole project\n  \"compilerOptions\": { \"strict\": true }\n}\n", path: "tsconfig.json" },
        { code: "[1, 2, 3]\n", path: "list.json" },
      ],
      invalid: [
        { code: "{\"a\": }\n", path: "sample.json" },
        { code: "", path: "empty.json" },
      ],
    },
  },
  'missing-schema-declaration': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Missing JSON schema declaration.',
    docs: 'missing-schema-declaration',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"id\": {\n      \"type\": \"integer\"\n    }\n  }\n}\n", path: "undeclared.schema.json", nearMiss: true },
      ],
      invalid: [
        { code: "{\n  \"type\": \"object\",\n  \"properties\": {\n    \"id\": {\n      \"type\": \"integer\"\n    }\n  }\n}\n", path: "undeclared.schema.json" },
      ],
    },
  },
  'undefined-required-field': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Undefined required field "{field}".',
    docs: 'undefined-required-field',
    thresholds: [],
    samples: {
      valid: [
        { code: SCHEMA_ID_REQUIRED, path: "required-cols.schema.json", nearMiss: true },
      ],
      invalid: [
        { code: "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"id\": {\n      \"type\": \"integer\"\n    }\n  },\n  \"required\": [\n    \"unknown_col\"\n  ]\n}\n", path: "required-cols.schema.json" },
      ],
    },
  },
  'invalid-type': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Invalid type for field "{field}".',
    docs: 'invalid-type',
    thresholds: [],
    samples: {
      valid: [
        { code: SCHEMA_AGE_TYPED, path: "typed-age.schema.json", nearMiss: true },
      ],
      invalid: [
        { code: "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"age\": {\n      \"type\": \"intger\"\n    }\n  }\n}\n", path: "typed-age.schema.json" },
      ],
    },
  },
  'invalid-range': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Invalid range for field "{field}".',
    docs: 'invalid-range',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"age\": {\n      \"type\": \"integer\",\n      \"minimum\": 0,\n      \"maximum\": 120\n    }\n  }\n}\n", path: "ranged-age.schema.json", nearMiss: true },
      ],
      invalid: [
        { code: "{\n  \"$schema\": \"http://json-schema.org/draft-07/schema#\",\n  \"type\": \"object\",\n  \"properties\": {\n    \"age\": {\n      \"type\": \"integer\",\n      \"minimum\": 200,\n      \"maximum\": 100\n    }\n  }\n}\n", path: "ranged-age.schema.json" },
      ],
    },
  },
  'type-mismatch': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Type mismatch for field "{field}".',
    docs: 'type-mismatch',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\"age\": 30}\n", path: "person-age.data.json", files: { "person-age.schema.json": SCHEMA_AGE_TYPED }, nearMiss: true },
        { code: "{\"age\": \"thirty\"}\n", path: "orphan.data.json" },
      ],
      invalid: [
        { code: "{\"age\": \"thirty\"}\n", path: "person-age.data.json", files: { "person-age.schema.json": SCHEMA_AGE_TYPED } },
      ],
    },
  },
  'string-too-short': {
    input: ['schema-json'],
    resolvable: false,
    message: 'String value too short for field "{field}".',
    docs: 'string-too-short',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\"name\": \"ab\"}\n", path: "user-name.data.json", files: { "user-name.schema.json": SCHEMA_NAME_MINLENGTH }, nearMiss: true },
      ],
      invalid: [
        { code: "{\"name\": \"a\"}\n", path: "user-name.data.json", files: { "user-name.schema.json": SCHEMA_NAME_MINLENGTH } },
      ],
    },
  },
  'string-too-long': {
    input: ['schema-json'],
    resolvable: false,
    message: 'String value too long for field "{field}".',
    docs: 'string-too-long',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\"code\": \"ab\"}\n", path: "short-code.data.json", files: { "short-code.schema.json": SCHEMA_CODE_MAXLENGTH }, nearMiss: true },
      ],
      invalid: [
        { code: "{\"code\": \"abcdefghij\"}\n", path: "short-code.data.json", files: { "short-code.schema.json": SCHEMA_CODE_MAXLENGTH } },
      ],
    },
  },
  'pattern-mismatch': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Value does not match pattern for field "{field}".',
    docs: 'pattern-mismatch',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\"email\": \"a@b.com\"}\n", path: "contact.data.json", files: { "contact.schema.json": SCHEMA_EMAIL_PATTERN }, nearMiss: true },
      ],
      invalid: [
        { code: "{\"email\": \"not-an-email\"}\n", path: "contact.data.json", files: { "contact.schema.json": SCHEMA_EMAIL_PATTERN } },
      ],
    },
  },
  'invalid-format': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Invalid format for field "{field}".',
    docs: 'invalid-format',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\"date\": \"2024-02-29\", \"email\": \"a@b.com\"}\n", path: "event.data.json", files: { "event.schema.json": SCHEMA_DATE_FORMATS }, nearMiss: true },
      ],
      invalid: [
        { code: "{\"date\": \"2023-02-29\"}\n", path: "event.data.json", files: { "event.schema.json": SCHEMA_DATE_FORMATS } },
        { code: "{\"email\": \"not-an-email\"}\n", path: "event.data.json", files: { "event.schema.json": SCHEMA_DATE_FORMATS } },
      ],
    },
  },
  'below-minimum': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Value below minimum for field "{field}".',
    docs: 'below-minimum',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\"count\": 5}\n", path: "order-qty.data.json", files: { "order-qty.schema.json": SCHEMA_COUNT_MINIMUM }, nearMiss: true },
      ],
      invalid: [
        { code: "{\"count\": 0}\n", path: "order-qty.data.json", files: { "order-qty.schema.json": SCHEMA_COUNT_MINIMUM } },
      ],
    },
  },
  'above-maximum': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Value above maximum for field "{field}".',
    docs: 'above-maximum',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\"count\": 5}\n", path: "page-size.data.json", files: { "page-size.schema.json": SCHEMA_COUNT_MAXIMUM }, nearMiss: true },
      ],
      invalid: [
        { code: "{\"count\": 100}\n", path: "page-size.data.json", files: { "page-size.schema.json": SCHEMA_COUNT_MAXIMUM } },
      ],
    },
  },
  'too-few-items': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Too few items for field "{field}".',
    docs: 'too-few-items',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\"tags\": [\"a\", \"b\"]}\n", path: "tag-set.data.json", files: { "tag-set.schema.json": SCHEMA_TAGS_MINITEMS }, nearMiss: true },
      ],
      invalid: [
        { code: "{\"tags\": []}\n", path: "tag-set.data.json", files: { "tag-set.schema.json": SCHEMA_TAGS_MINITEMS } },
      ],
    },
  },
  'too-many-items': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Too many items for field "{field}".',
    docs: 'too-many-items',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\"tags\": [\"a\"]}\n", path: "label-set.data.json", files: { "label-set.schema.json": SCHEMA_TAGS_MAXITEMS }, nearMiss: true },
      ],
      invalid: [
        { code: "{\"tags\": [\"a\", \"b\", \"c\", \"d\"]}\n", path: "label-set.data.json", files: { "label-set.schema.json": SCHEMA_TAGS_MAXITEMS } },
      ],
    },
  },
  'missing-required-field': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Missing required field "{field}".',
    docs: 'missing-required-field',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\"id\": 1}\n", path: "record.data.json", files: { "record.schema.json": SCHEMA_ID_REQUIRED }, nearMiss: true },
      ],
      invalid: [
        { code: "{}\n", path: "record.data.json", files: { "record.schema.json": SCHEMA_ID_REQUIRED } },
      ],
    },
  },
  'unexpected-property': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Unexpected property "{property}".',
    docs: 'unexpected-property',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\"id\": 1}\n", path: "strict-row.data.json", files: { "strict-row.schema.json": SCHEMA_ID_CLOSED }, nearMiss: true },
      ],
      invalid: [
        { code: "{\"id\": 1, \"extra\": 2}\n", path: "strict-row.data.json", files: { "strict-row.schema.json": SCHEMA_ID_CLOSED } },
      ],
    },
  },
  'enum-mismatch': {
    input: ['schema-json'],
    resolvable: false,
    message: 'Value does not match any enum value for field "{field}".',
    docs: 'enum-mismatch',
    thresholds: [],
    samples: {
      valid: [
        { code: "{\"status\": \"active\"}\n", path: "account.data.json", files: { "account.schema.json": SCHEMA_STATUS_ENUM }, nearMiss: true },
      ],
      invalid: [
        { code: "{\"status\": \"actiev\"}\n", path: "account.data.json", files: { "account.schema.json": SCHEMA_STATUS_ENUM } },
      ],
    },
  },
  // SQL-injection → emitted by the schema-code visitor over TS/JS source.
  'dynamic-sql-construction': {
    input: ['schema-code'],
    resolvable: false,
    message: 'SQL query built via string interpolation or concatenation in {method}; use parameterized queries.',
    docs: 'dynamic-sql-construction',
    thresholds: [],
    samples: {
      valid: [
        { code: 'const db: D1Database = getDb();\ndb.query("SELECT * FROM t WHERE id = ?", [id])', nearMiss: true },
      ],
      invalid: [
        { code: 'const db: D1Database = getDb();\ndb.query("SELECT * FROM t WHERE id = " + id)' },
      ],
    },
  },
  // Table naming-convention check → emitted by the schema-code visitor.
  // Spec 38 R5: renamed from `naming-convention` (see src/ruleAliases.ts).
  'table-naming-convention': {
    input: ['schema-code'],
    resolvable: false,
    message: 'Table name "{table}" should use snake_case convention.',
    docs: 'table-naming-convention',
    thresholds: [],
    samples: {
      valid: [
        { code: 'const t = sql`SELECT * FROM user_profiles`', nearMiss: true },
      ],
      invalid: [
        { code: 'const t = sql`SELECT * FROM UserProfiles`' },
      ],
    },
  },
  // Cross-file unknown-table detection → emitted by the schema Stage 3 reducer.
  'unknown-table': {
    input: ['schema-code'],
    resolvable: true,
    message: 'Reference to unknown table "{table}" ({type}). Did you mean: {suggestions}?',
    docs: 'unknown-table',
    thresholds: [],
    samples: {
      valid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** Reads one row for a caller. */\nexport function loadRow(id: string): unknown {\n  return db.prepare('SELECT id, name FROM users WHERE id = ?').get(id);\n}\n", path: "repo.ts", files: { "schema.sql": USERS_DDL }, ownProject: true, nearMiss: true },
        { code: "/** Reads rows for a caller. */\nexport async function loadRows(db: D1Database, id: string): Promise<unknown> {\n  return db.prepare('SELECT id, name FROM users WHERE id = ?').bind(id).all();\n}\n", path: "workers/api/src/repo.ts", files: { "workers/api/package.json": D1_WORKSPACE_MANIFEST, "workers/api/wrangler.jsonc": D1_WORKSPACE_WRANGLER, "workers/api/schema.sql": USERS_DDL }, ownProject: true, dependencies: {}, nearMiss: true },
      ],
      invalid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** Reads one row for a caller. */\nexport function loadRow(id: string): unknown {\n  return db.prepare('SELECT id, name FROM user WHERE id = ?').get(id);\n}\n", path: "repo.ts", files: { "schema.sql": USERS_DDL }, ownProject: true, resolution: { action: "use-known-table", summary: "Rename the table reference 'user' to the nearest known table: 'users'.", symbols: ["users"] } },
        // A D1 worker in a workspace package: its driver is its own wrangler binding, not the root's.
        { code: "/** Reads rows for a caller. */\nexport async function loadRows(db: D1Database, id: string): Promise<unknown> {\n  return db.prepare('SELECT id, name FROM user WHERE id = ?').bind(id).all();\n}\n", path: "workers/api/src/repo.ts", files: { "workers/api/package.json": D1_WORKSPACE_MANIFEST, "workers/api/wrangler.jsonc": D1_WORKSPACE_WRANGLER, "workers/api/schema.sql": USERS_DDL }, ownProject: true, dependencies: {}, resolution: { action: "use-known-table", summary: "Rename the table reference 'user' to the nearest known table: 'users'.", symbols: ["users"] } },
      ],
    },
  },
  // Cross-file stale-table-reference detection → emitted by the schema Stage 3
  // reducer. Distinguishes "never existed" (unknown-table) from "existed and was
  // dropped in a migration" (stale-table-reference): the latter is a stale code
  // reference, not a typo, so the message names the dropping migration and the
  // tables it created in its place.
  'stale-table-reference': {
    input: ['schema-code'],
    resolvable: true,
    message: 'Reference to dropped table "{table}" — dropped in {migration}.',
    docs: 'stale-table-reference',
    thresholds: [],
    samples: {
      valid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** Reads one row for a caller. */\nexport function loadRow(id: string): unknown {\n  return db.prepare('SELECT id, name FROM users WHERE id = ?').get(id);\n}\n", path: "repo.ts", files: { "migrations/001_init.sql": "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\nCREATE TABLE legacy_orders (id INTEGER PRIMARY KEY);\n", "migrations/002_drop_legacy.sql": "DROP TABLE legacy_orders;\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** Reads one row for a caller. */\nexport function loadRow(id: string): unknown {\n  return db.prepare('SELECT id FROM legacy_orders WHERE id = ?').get(id);\n}\n", path: "repo.ts", files: { "migrations/001_init.sql": "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL);\nCREATE TABLE legacy_orders (id INTEGER PRIMARY KEY);\n", "migrations/002_drop_legacy.sql": "DROP TABLE legacy_orders;\n" }, ownProject: true, resolution: { action: "update-stale-reference", summary: "The table 'legacy_orders' was dropped in 002_drop_legacy.sql and was not recreated — update or remove this reference.", symbols: ["legacy_orders"] } },
      ],
    },
  },
  // Per-function query-count ceiling → emitted by the schema-code visitor.
  // Tunable via maxQueriesPerFunction (default DEFAULT_MAX_QUERIES_PER_FUNCTION); listed under `schema`, which
  // (like the other schema rules) has no config shape in the threshold-validation
  // test, so the knob is documented here rather than declared in `thresholds`.
  'too-many-queries': {
    input: ['schema-code'],
    resolvable: false,
    message: 'Function "{name}" has {count} queries, exceeding the maximum of {max}.',
    docs: 'too-many-queries',
    thresholds: [],
    samples: {
      valid: [
        { code: 'const db: D1Database = getDb();\nfunction getUser(id) {\n  return db.query("SELECT * FROM users WHERE id = ?", [id]);\n}', nearMiss: true },
      ],
      invalid: [
        { code: 'const db: D1Database = getDb();\nfunction loadDashboard() {\n  db.query("SELECT * FROM users");\n  db.query("SELECT * FROM orders");\n  db.query("SELECT * FROM products");\n  db.query("SELECT * FROM reviews");\n  db.query("SELECT * FROM events");\n  db.query("SELECT * FROM alerts");\n}' },
      ],
    },
  },
  // Spec 58 R1 — DB-call SQL held in an unresolvable identifier (imported
  // constant, computed/concatenated expression, call result) is no longer a
  // violation rule. It moved to the coverage-diagnostics channel
  // (`CoverageDiagnostic`, kind `unresolved-query`) — surfaced in the report
  // with file+line, never blocking. The registry entry is removed so derived
  // coverage doesn't classify it `clean` (which would assert the tool checked
  // something it no longer checks as a finding).

  // ── react (reactAnalyzer) ───────────────────────────────────────────────
  'hooks-naming': {
    input: ['files'],
    resolvable: false,
    message: 'React hook "{name}" does not follow the "use*" naming convention.',
    docs: 'hooks-naming',
    thresholds: [],
    samples: {
      valid: [
        { code: "import { useState } from 'react';\nfunction useCount(): number {\n  const [count] = useState(0);\n  return count;\n}\nexport function Counter() {\n  const count = useCount();\n  return <span>{count}</span>;\n}\n", nearMiss: true },
      ],
      invalid: [
        { code: "import { useState } from 'react';\nfunction getCount(): number {\n  const [count] = useState(0);\n  return count;\n}\nexport function Counter() {\n  const count = getCount();\n  return <span>{count}</span>;\n}\n" },
      ],
    },
  },
  'complexity': {
    input: ['files'],
    resolvable: false,
    message: 'Component "{name}" has cyclomatic complexity {complexity}, exceeding the component maximum of {max}.',
    docs: 'complexity',
    thresholds: ['maxComponentComplexity'],
    thresholdRationale: '10 flagged ordinary components with a few conditionals (66 findings on recall-protocol). ESLint\'s own `complexity` default is 20; a component with 20 branches is genuinely complex.',
    samples: {
      valid: [
        { code: 'function Simple({ x }) {\n  return <div>{x}</div>;\n}', nearMiss: true },
      ],
      invalid: [
        {
          // 22 `if` statements — component complexity (base 1 + one per branch)
          // must exceed maxComponentComplexity (20). The old sample had 6
          // branches (complexity 7), under the recalibrated ceiling, so it never
          // fired.
          code: 'function Complex(props) {\n  if (props.x === 1) return <C1 />;\n  if (props.x === 2) return <C2 />;\n  if (props.x === 3) return <C3 />;\n  if (props.x === 4) return <C4 />;\n  if (props.x === 5) return <C5 />;\n  if (props.x === 6) return <C6 />;\n  if (props.x === 7) return <C7 />;\n  if (props.x === 8) return <C8 />;\n  if (props.x === 9) return <C9 />;\n  if (props.x === 10) return <C10 />;\n  if (props.x === 11) return <C11 />;\n  if (props.x === 12) return <C12 />;\n  if (props.x === 13) return <C13 />;\n  if (props.x === 14) return <C14 />;\n  if (props.x === 15) return <C15 />;\n  if (props.x === 16) return <C16 />;\n  if (props.x === 17) return <C17 />;\n  if (props.x === 18) return <C18 />;\n  if (props.x === 19) return <C19 />;\n  if (props.x === 20) return <C20 />;\n  if (props.x === 21) return <C21 />;\n  if (props.x === 22) return <C22 />;\n  return <Z />;\n}',
        },
      ],
    },
  },
  'missing-props': {
    input: ['files'],
    resolvable: false,
    message: 'React component "{name}" is missing prop-types.',
    docs: 'missing-props',
    thresholds: [],
    samples: {
      valid: [
        { code: "import PropTypes from 'prop-types';\n\n/** A price tag. */\nexport function Price({ amount }) {\n  return <span>{amount}</span>;\n}\nPrice.propTypes = { amount: PropTypes.number };\n", path: "Price.jsx", nearMiss: true },
        { code: "/** The logo. */\nexport function Logo() {\n  return <img src=\"logo.png\" alt=\"Logo\" />;\n}\n", path: "Logo.jsx" },
        { code: "/** A price tag. */\nexport function Price({ amount }: { amount: number }) {\n  return <span>{amount}</span>;\n}\n", path: "Price.tsx" },
      ],
      invalid: [
        { code: "/** A price tag. */\nexport function Price({ amount }) {\n  return <span>{amount}</span>;\n}\n", path: "Price.jsx" },
      ],
    },
  },
  'no-error-boundary': {
    input: ['files'],
    resolvable: false,
    message: 'React component tree is missing an error boundary.',
    docs: 'no-error-boundary',
    thresholds: [],
    samples: {
      valid: [
        { code: "/** Application root. */\nimport { createRoot } from 'react-dom/client';\nimport { ErrorBoundary } from './ErrorBoundary';\nimport { Widget0 } from './Widget0';\nimport { Widget1 } from './Widget1';\nimport { Widget2 } from './Widget2';\nimport { Widget3 } from './Widget3';\nimport { Widget4 } from './Widget4';\nimport { Widget5 } from './Widget5';\nimport { Widget6 } from './Widget6';\nimport { Widget7 } from './Widget7';\nimport { Widget8 } from './Widget8';\nimport { Widget9 } from './Widget9';\nimport { Widget10 } from './Widget10';\nexport function App() {\n  return <ErrorBoundary><Widget0 /><Widget1 /><Widget2 /><Widget3 /><Widget4 /><Widget5 /><Widget6 /><Widget7 /><Widget8 /><Widget9 /><Widget10 /></ErrorBoundary>;\n}\ncreateRoot(document.getElementById('root')!).render(<App />);\n", path: "main.tsx", files: { "Widget0.tsx": "/** Widget0 panel. */\nexport function Widget0() {\n  return <section>Widget0</section>;\n}\n", "Widget1.tsx": "/** Widget1 panel. */\nexport function Widget1() {\n  return <section>Widget1</section>;\n}\n", "Widget2.tsx": "/** Widget2 panel. */\nexport function Widget2() {\n  return <section>Widget2</section>;\n}\n", "Widget3.tsx": "/** Widget3 panel. */\nexport function Widget3() {\n  return <section>Widget3</section>;\n}\n", "Widget4.tsx": "/** Widget4 panel. */\nexport function Widget4() {\n  return <section>Widget4</section>;\n}\n", "Widget5.tsx": "/** Widget5 panel. */\nexport function Widget5() {\n  return <section>Widget5</section>;\n}\n", "Widget6.tsx": "/** Widget6 panel. */\nexport function Widget6() {\n  return <section>Widget6</section>;\n}\n", "Widget7.tsx": "/** Widget7 panel. */\nexport function Widget7() {\n  return <section>Widget7</section>;\n}\n", "Widget8.tsx": "/** Widget8 panel. */\nexport function Widget8() {\n  return <section>Widget8</section>;\n}\n", "Widget9.tsx": "/** Widget9 panel. */\nexport function Widget9() {\n  return <section>Widget9</section>;\n}\n", "Widget10.tsx": "/** Widget10 panel. */\nexport function Widget10() {\n  return <section>Widget10</section>;\n}\n", "ErrorBoundary.tsx": "/** Catches render errors below it. */\nimport { Component, type ReactNode } from 'react';\nexport class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {\n  state = { failed: false };\n  static getDerivedStateFromError() { return { failed: true }; }\n  componentDidCatch(error: Error) { console.error(error); }\n  render() { return this.state.failed ? <p>Something went wrong.</p> : this.props.children; }\n}\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** Application root. */\nimport { createRoot } from 'react-dom/client';\nimport { Widget0 } from './Widget0';\nimport { Widget1 } from './Widget1';\nimport { Widget2 } from './Widget2';\nimport { Widget3 } from './Widget3';\nimport { Widget4 } from './Widget4';\nimport { Widget5 } from './Widget5';\nimport { Widget6 } from './Widget6';\nimport { Widget7 } from './Widget7';\nimport { Widget8 } from './Widget8';\nimport { Widget9 } from './Widget9';\nimport { Widget10 } from './Widget10';\nexport function App() {\n  return <main><Widget0 /><Widget1 /><Widget2 /><Widget3 /><Widget4 /><Widget5 /><Widget6 /><Widget7 /><Widget8 /><Widget9 /><Widget10 /></main>;\n}\ncreateRoot(document.getElementById('root')!).render(<App />);\n", path: "main.tsx", files: { "Widget0.tsx": "/** Widget0 panel. */\nexport function Widget0() {\n  return <section>Widget0</section>;\n}\n", "Widget1.tsx": "/** Widget1 panel. */\nexport function Widget1() {\n  return <section>Widget1</section>;\n}\n", "Widget2.tsx": "/** Widget2 panel. */\nexport function Widget2() {\n  return <section>Widget2</section>;\n}\n", "Widget3.tsx": "/** Widget3 panel. */\nexport function Widget3() {\n  return <section>Widget3</section>;\n}\n", "Widget4.tsx": "/** Widget4 panel. */\nexport function Widget4() {\n  return <section>Widget4</section>;\n}\n", "Widget5.tsx": "/** Widget5 panel. */\nexport function Widget5() {\n  return <section>Widget5</section>;\n}\n", "Widget6.tsx": "/** Widget6 panel. */\nexport function Widget6() {\n  return <section>Widget6</section>;\n}\n", "Widget7.tsx": "/** Widget7 panel. */\nexport function Widget7() {\n  return <section>Widget7</section>;\n}\n", "Widget8.tsx": "/** Widget8 panel. */\nexport function Widget8() {\n  return <section>Widget8</section>;\n}\n", "Widget9.tsx": "/** Widget9 panel. */\nexport function Widget9() {\n  return <section>Widget9</section>;\n}\n", "Widget10.tsx": "/** Widget10 panel. */\nexport function Widget10() {\n  return <section>Widget10</section>;\n}\n" }, ownProject: true },
      ],
    },
  },
  'performance': {
    input: ['files'],
    resolvable: false,
    message: 'React component "{name}" is missing memoization.',
    docs: 'performance',
    thresholds: [],
    samples: {
      valid: [
        { code: "import { memo } from 'react';\nexport const Status = memo(function Status({ code }: { code: number }) {\n  if (code === 200) return <b>ok</b>;\n  if (code === 301) return <b>moved</b>;\n  if (code === 404) return <b>missing</b>;\n  if (code === 429) return <b>slow down</b>;\n  if (code === 500) return <b>error</b>;\n  return code > 500 ? <b>down</b> : <b>other</b>;\n});\n", nearMiss: true },
      ],
      invalid: [
        { code: "export function Status({ code }: { code: number }) {\n  if (code === 200) return <b>ok</b>;\n  if (code === 301) return <b>moved</b>;\n  if (code === 404) return <b>missing</b>;\n  if (code === 429) return <b>slow down</b>;\n  if (code === 500) return <b>error</b>;\n  return code > 500 ? <b>down</b> : <b>other</b>;\n}\n" },
      ],
    },
  },
  'accessibility': {
    input: ['files'],
    resolvable: false,
    message: 'Accessibility issue in component "{name}": {issue}.',
    docs: 'accessibility',
    thresholds: [],
    samples: {
      valid: [
        { code: "export function Logo() {\n  return <img src=\"logo.png\" alt=\"Company logo\" />;\n}\n", nearMiss: true },
      ],
      invalid: [
        { code: "export function Logo() {\n  return <img src=\"logo.png\" />;\n}\n" },
      ],
    },
  },
  'raw-element': {
    input: ['files'],
    resolvable: true,
    message: 'raw `<{element}>` — this project uses `{wrapper}` ({file}, rendered in {renders} files).',
    docs: 'raw-element',
    thresholds: ['wrapperMinUsages', 'wrapperMinRenders'],
    samples: {
      valid: [
        { code: "/** Save form. */\nimport { Button } from './Button';\nexport function SaveForm({ act }: { act: () => void }) {\n  return <Button onClick={act}>Save</Button>;\n}\n", path: "SaveForm.tsx", files: { "Button.tsx": "/** The design-system button. */\nimport type { ReactNode } from 'react';\nexport function Button({ children, onClick }: { children: ReactNode; onClick: () => void }) {\n  return <button className=\"btn\" onClick={onClick}>{children}</button>;\n}\n", "ToolbarA.tsx": "/** Toolbar A. */\nimport { Button } from './Button';\nexport function ToolbarA({ go }: { go: () => void }) {\n  return <div><Button onClick={go}>One</Button><Button onClick={go}>Two</Button><Button onClick={go}>Three</Button></div>;\n}\n", "ToolbarB.tsx": "/** Toolbar B. */\nimport { Button } from './Button';\nexport function ToolbarB({ go }: { go: () => void }) {\n  return <div><Button onClick={go}>One</Button><Button onClick={go}>Two</Button><Button onClick={go}>Three</Button></div>;\n}\n", "CancelForm.tsx": "/** Cancel form. */\nimport { Button } from './Button';\nexport function CancelForm({ act }: { act: () => void }) {\n  return <Button onClick={act}>Cancel</Button>;\n}\n", "ResetForm.tsx": "/** Reset form. */\nimport { Button } from './Button';\nexport function ResetForm({ act }: { act: () => void }) {\n  return <Button onClick={act}>Reset</Button>;\n}\n", "DeleteForm.tsx": "/** Delete form. */\nimport { Button } from './Button';\nexport function DeleteForm({ act }: { act: () => void }) {\n  return <Button onClick={act}>Delete</Button>;\n}\n", "PreviewForm.tsx": "/** Preview form. */\nimport { Button } from './Button';\nexport function PreviewForm({ act }: { act: () => void }) {\n  return <Button onClick={act}>Preview</Button>;\n}\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** Save form. */\nexport function SaveForm({ act }: { act: () => void }) {\n  return <button onClick={act}>Save</button>;\n}\n", path: "SaveForm.tsx", files: { "Button.tsx": "/** The design-system button. */\nimport type { ReactNode } from 'react';\nexport function Button({ children, onClick }: { children: ReactNode; onClick: () => void }) {\n  return <button className=\"btn\" onClick={onClick}>{children}</button>;\n}\n", "ToolbarA.tsx": "/** Toolbar A. */\nimport { Button } from './Button';\nexport function ToolbarA({ go }: { go: () => void }) {\n  return <div><Button onClick={go}>One</Button><Button onClick={go}>Two</Button><Button onClick={go}>Three</Button></div>;\n}\n", "ToolbarB.tsx": "/** Toolbar B. */\nimport { Button } from './Button';\nexport function ToolbarB({ go }: { go: () => void }) {\n  return <div><Button onClick={go}>One</Button><Button onClick={go}>Two</Button><Button onClick={go}>Three</Button></div>;\n}\n", "CancelForm.tsx": "/** Cancel form. */\nexport function CancelForm({ act }: { act: () => void }) {\n  return <button onClick={act}>Cancel</button>;\n}\n", "ResetForm.tsx": "/** Reset form. */\nexport function ResetForm({ act }: { act: () => void }) {\n  return <button onClick={act}>Reset</button>;\n}\n", "DeleteForm.tsx": "/** Delete form. */\nexport function DeleteForm({ act }: { act: () => void }) {\n  return <button onClick={act}>Delete</button>;\n}\n", "PreviewForm.tsx": "/** Preview form. */\nexport function PreviewForm({ act }: { act: () => void }) {\n  return <button onClick={act}>Preview</button>;\n}\n" }, ownProject: true, resolution: { action: "use-wrapper", summary: "Replace raw <button> in SaveForm with the project's <Button> component (Button.tsx).", symbols: ["Button"] } },
      ],
    },
  },

  // ── invariants (invariantsAnalyzer) — no fixed violation IDs ────────────
  // Spec 59 — `config-error` / `engine-error` moved off the severity ladder to
  // the coverage-diagnostics channel (`CoverageDiagnostic`, kinds `config-error`
  // / `engine-error`). A bad `.codeauditor.json` or a rule-engine failure is a
  // tool-side "couldn't do its job", not a defect in the audited code. The
  // registry entries are removed so derived coverage doesn't classify them
  // `clean` (which would assert the tool checked something it no longer checks
  // as a finding).

  // ── schema-validator (src/core/wireContract.ts) ──────────────────────────────────
  'schema-field-mismatch': {
    input: ['wire-schemas'],
    resolvable: false,
    message: 'Schema field type-name strings differ: {detail}.',
    docs: 'schema-field-mismatch',
    thresholds: [],
    samples: {
      valid: [
        { code: "/** The User as the client sees it. */\nexport interface User {\n  id: string;\n  age: number;\n}\n", path: "web/user.ts", files: { "api/user.go": GO_API_USER, "go.mod": GO_MOD_SAMPLES }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** The User as the client sees it. */\nexport interface User {\n  id: string;\n  age: string;\n}\n", path: "web/user.ts", files: { "api/user.go": GO_API_USER, "go.mod": GO_MOD_SAMPLES }, ownProject: true },
      ],
    },
  },
  'missing-field': {
    input: ['wire-schemas'],
    resolvable: false,
    message: 'Missing field: {field}.',
    docs: 'missing-field',
    thresholds: [],
    samples: {
      valid: [
        { code: "/** The CreateUserRequest as the client sees it. */\nexport interface CreateUserRequest {\n  email: string;\n  role: string;\n}\n", path: "web/user.ts", files: { "api/user.go": GO_API_CREATE_USER, "go.mod": GO_MOD_SAMPLES }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** The CreateUserRequest as the client sees it. */\nexport interface CreateUserRequest {\n  email: string;\n}\n", path: "web/user.ts", files: { "api/user.go": GO_API_CREATE_USER, "go.mod": GO_MOD_SAMPLES }, ownProject: true },
      ],
    },
  },
  'extra-field': {
    input: ['wire-schemas'],
    resolvable: false,
    message: 'Extra field: {field}.',
    docs: 'extra-field',
    thresholds: [],
    samples: {
      valid: [
        { code: "/** The User as the client sees it. */\nexport interface User {\n  id: string;\n  age: number;\n}\n", path: "web/user.ts", files: { "api/user.go": GO_API_USER, "go.mod": GO_MOD_SAMPLES }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** The User as the client sees it. */\nexport interface User {\n  id: string;\n  age: number;\n  nickname: string;\n}\n", path: "web/user.ts", files: { "api/user.go": GO_API_USER, "go.mod": GO_MOD_SAMPLES }, ownProject: true },
      ],
    },
  },
  // ── dependency-graph (DependencyGraphBuilder) ───────────────────────────
  'circular-dependency': {
    input: ['cross-language-entities'],
    resolvable: false,
    message: 'Circular dependency detected: {cycle}.',
    docs: 'circular-dependency',
    thresholds: [],
    samples: {
      valid: [
        { code: "/** Order totals. */\nimport { tax } from './b';\nexport function total(n: number): number { return n + tax(n); }\n", path: "a.ts", files: { "b.ts": "/** Tax rules. */\nexport function tax(n: number): number { return n * 0.1; }\n", "index.ts": "/** Entry. */\nimport { total } from './a';\nconsole.log(total(1));\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** Order totals. */\nimport { tax } from './b';\nexport function total(n: number): number { return n + tax(n); }\n", path: "a.ts", files: { "b.ts": "/** Tax rules. */\nimport { total } from './a';\nexport function tax(n: number): number { return n > 100 ? total(0) : n * 0.1; }\n", "index.ts": "/** Entry. */\nimport { total } from './a';\nconsole.log(total(1));\n" }, ownProject: true },
      ],
    },
  },
  'tight-coupling': {
    input: ['cross-language-entities'],
    resolvable: false,
    message: 'Tight coupling detected between {a} and {b}.',
    docs: 'tight-coupling',
    thresholds: [],
    thresholdRationale: 'Pairwise coupling (cross-cluster edges / (cross + internal edges)) > 0.7 with ≥ 3 cross edges — two packages are tightly coupled when their mutual edges dominate the edges that stay inside either package. The prior metric measured single-cluster cohesion (internal / incident edges), which inverted the concept and flagged well-factored packages; this measures actual coupling between distinct clusters.',
    samples: {
      valid: [
        { code: "/** Entry. */\nimport { ordera } from './orders/a';\nimport { billx } from './billing/x';\nconsole.log(ordera(), billx());\n", path: "index.ts", files: { "orders/a.ts": "/** orders step a. */\nexport function ordera(): number { return 1; }\n", "orders/b.ts": "/** orders step b. */\nimport { ordera } from './a';\nexport function orderb(): number { return ordera(); }\n", "orders/c.ts": "/** orders step c. */\nimport { ordera } from './a';\nexport function orderc(): number { return ordera(); }\n", "billing/x.ts": "/** billing step x. */\nexport function billx(): number { return 1; }\n", "billing/y.ts": "/** billing step y. */\nimport { billx } from './x';\nexport function billy(): number { return billx(); }\n", "billing/z.ts": "/** billing step z. */\nimport { billx } from './x';\nexport function billz(): number { return billx(); }\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** Entry. */\nimport { ordera } from './orders/a';\nimport { billx } from './billing/x';\nconsole.log(ordera(), billx());\n", path: "index.ts", files: { "orders/a.ts": "/** orders step a. */\nimport { billx } from '../billing/x';\nimport { billy } from '../billing/y';\nimport { billz } from '../billing/z';\nexport function ordera(): number { return billx() + billy() + billz(); }\n", "orders/b.ts": "/** orders step b. */\nimport { billx } from '../billing/x';\nimport { billy } from '../billing/y';\nimport { billz } from '../billing/z';\nexport function orderb(): number { return billx() + billy() + billz(); }\n", "orders/c.ts": "/** orders step c. */\nimport { billx } from '../billing/x';\nimport { billy } from '../billing/y';\nimport { billz } from '../billing/z';\nexport function orderc(): number { return billx() + billy() + billz(); }\n", "billing/x.ts": "/** billing step x. */\nimport { ordera } from '../orders/a';\nimport { orderb } from '../orders/b';\nimport { orderc } from '../orders/c';\nexport function billx(): number { return ordera() + orderb() + orderc(); }\n", "billing/y.ts": "/** billing step y. */\nimport { ordera } from '../orders/a';\nimport { orderb } from '../orders/b';\nimport { orderc } from '../orders/c';\nexport function billy(): number { return ordera() + orderb() + orderc(); }\n", "billing/z.ts": "/** billing step z. */\nimport { ordera } from '../orders/a';\nimport { orderb } from '../orders/b';\nimport { orderc } from '../orders/c';\nexport function billz(): number { return ordera() + orderb() + orderc(); }\n" }, ownProject: true },
      ],
    },
  },
  'orphaned-nodes': {
    input: ['cross-language-entities'],
    resolvable: false,
    message: 'Orphaned node "{node}": nothing in the analyzed code calls or references it. Files excluded from the audit (excludePaths, such as tests) are not read and may still call it.',
    docs: 'orphaned-nodes',
    thresholds: [],
    samples: {
      valid: [
        { code: "/** Formatting helpers. */\nexport function money(n: number): string { return '$' + n; }\n\n/** Formats a percentage, for importers outside this tree. */\nexport function percent(n: number): string { return n + '%'; }\n", path: "format.ts", files: { "index.ts": "/** Entry. */\nimport { money } from './format';\nconsole.log(money(1));\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** Formatting helpers. */\nexport function money(n: number): string { return '$' + n; }\n\n/** Formats a percentage. Nothing calls it. */\nfunction percent(n: number): string { return n + '%'; }\n", path: "format.ts", files: { "index.ts": "/** Entry. */\nimport { money } from './format';\nconsole.log(money(1));\n" }, ownProject: true },
      ],
    },
  },
  'unreferenced-module': {
    input: ['cross-language-entities'],
    resolvable: true,
    message: 'Module is exported but has no importer resolved from this tree and is not a framework entry point — unreferenced within this tree. Files excluded from the audit (excludePaths, such as tests) are not read and may still import it.',
    docs: 'unreferenced-module',
    thresholds: [],
    samples: {
      valid: [
        { code: "/** Formatting helpers. */\nexport function money(n: number): string { return '$' + n; }\n", path: "money.ts", files: { "index.ts": "/** Entry. */\nimport { money } from './money';\nconsole.log(money(1));\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** Formatting helpers. */\nexport function money(n: number): string { return '$' + n; }\n", path: "money.ts", files: { "index.ts": "/** Entry. */\nconsole.log('start');\n" }, ownProject: true, resolution: { action: "remove-or-wire-module", summary: "Search the excluded files (tests, specs) for imports of it, then: if nothing imports it, delete it; if only its own test imports it, delete it together with that test; if several tests or specs import it, it is test support (a fixture, mock or test helper): keep it, and move it to where those tests live, add its path to excludePaths, or dismiss this finding with that reason. If production code was meant to use it, import it where it belongs. If a tool or script loads it by path, run it from a package.json script (a file a script names is an entry point) or dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason \"…\"`)." } },
      ],
    },
  },
  // Spec 58 R2 — a dynamic import()/require() with a computed (non-static)
  // specifier is no longer a violation rule. It moved to the coverage-
  // diagnostics channel (`CoverageDiagnostic`, kind `unresolved-dynamic-import`)
  // — surfaced with file+line, never blocking. Removed from the registry so
  // derived coverage doesn't flip it to a false `clean`.

  // ── styles (src/phase/rules/styles.ts) ─────────────────────────────────
  'styles/value-drift': {
    input: ['styles-css'],
    resolvable: false,
    message: 'Color drift in "{property}": "{value}" is near-identical to "{canonical}" (ΔE = {d}). Consider using "{canonical}".',
    docs: 'styles/value-drift',
    thresholds: ['colorDeltaE'],
    samples: {
      valid: [
        { code: ".link {\n  color: #3b82f6;\n}\n", path: "link.css", files: { "button.css": ".btn {\n  color: #3b82f6;\n}\n\n.btn-outline {\n  border-color: #3b82f6;\n}\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: ".link {\n  color: #3b83f6;\n}\n", path: "link.css", files: { "button.css": ".btn {\n  color: #3b82f6;\n}\n\n.btn-outline {\n  border-color: #3b82f6;\n}\n" }, ownProject: true },
      ],
    },
  },
  'styles/off-scale': {
    input: ['styles-css'],
    resolvable: false,
    message: 'Value "{value}" is off the Tailwind spacing scale.',
    docs: 'styles/off-scale',
    thresholds: ['offScaleMinDeclarations'],
    samples: {
      valid: [
        { code: ".s0 {\n  padding: 4px;\n  margin: var(--space-2);\n}\n\n.s1 {\n  padding: 8px;\n  margin: var(--space-2);\n}\n\n.s2 {\n  padding: 12px;\n  margin: var(--space-2);\n}\n\n.s3 {\n  padding: 16px;\n  margin: var(--space-2);\n}\n\n.s4 {\n  padding: 24px;\n  margin: var(--space-2);\n}\n\n.s5 {\n  padding: 32px;\n  margin: var(--space-2);\n}\n\n.s6 {\n  padding: 4px;\n  margin: var(--space-2);\n}\n\n.s7 {\n  padding: 8px;\n  margin: var(--space-2);\n}\n\n.s8 {\n  padding: 12px;\n  margin: var(--space-2);\n}\n\n.s9 {\n  padding: 16px;\n  margin: var(--space-2);\n}\n\n.s10 {\n  padding: 24px;\n  margin: var(--space-2);\n}\n\n.s11 {\n  padding: 32px;\n  margin: var(--space-2);\n}\n\n.s12 {\n  padding: 4px;\n  margin: var(--space-2);\n}\n\n.s13 {\n  padding: 8px;\n  margin: var(--space-2);\n}\n\n.s14 {\n  padding: 12px;\n  margin: var(--space-2);\n}\n\n.s15 {\n  padding: 16px;\n  margin: var(--space-2);\n}\n\n.s16 {\n  padding: 24px;\n  margin: var(--space-2);\n}\n\n.s17 {\n  padding: 32px;\n  margin: var(--space-2);\n}\n\n.s18 {\n  padding: 4px;\n  margin: var(--space-2);\n}\n\n.s19 {\n  padding: 8px;\n  margin: var(--space-2);\n}\n\n.s20 {\n  padding: 12px;\n  margin: var(--space-2);\n}\n\n.s21 {\n  padding: 16px;\n  margin: var(--space-2);\n}\n\n.odd {\n  padding: 16px;\n}\n", path: "layout.css", files: { "tokens.css": ":root {\n  --space-1: 4px;\n  --space-2: 8px;\n  --space-3: 12px;\n  --space-4: 16px;\n  --space-5: 24px;\n  --space-6: 32px;\n}\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: ".s0 {\n  padding: 4px;\n  margin: var(--space-2);\n}\n\n.s1 {\n  padding: 8px;\n  margin: var(--space-2);\n}\n\n.s2 {\n  padding: 12px;\n  margin: var(--space-2);\n}\n\n.s3 {\n  padding: 16px;\n  margin: var(--space-2);\n}\n\n.s4 {\n  padding: 24px;\n  margin: var(--space-2);\n}\n\n.s5 {\n  padding: 32px;\n  margin: var(--space-2);\n}\n\n.s6 {\n  padding: 4px;\n  margin: var(--space-2);\n}\n\n.s7 {\n  padding: 8px;\n  margin: var(--space-2);\n}\n\n.s8 {\n  padding: 12px;\n  margin: var(--space-2);\n}\n\n.s9 {\n  padding: 16px;\n  margin: var(--space-2);\n}\n\n.s10 {\n  padding: 24px;\n  margin: var(--space-2);\n}\n\n.s11 {\n  padding: 32px;\n  margin: var(--space-2);\n}\n\n.s12 {\n  padding: 4px;\n  margin: var(--space-2);\n}\n\n.s13 {\n  padding: 8px;\n  margin: var(--space-2);\n}\n\n.s14 {\n  padding: 12px;\n  margin: var(--space-2);\n}\n\n.s15 {\n  padding: 16px;\n  margin: var(--space-2);\n}\n\n.s16 {\n  padding: 24px;\n  margin: var(--space-2);\n}\n\n.s17 {\n  padding: 32px;\n  margin: var(--space-2);\n}\n\n.s18 {\n  padding: 4px;\n  margin: var(--space-2);\n}\n\n.s19 {\n  padding: 8px;\n  margin: var(--space-2);\n}\n\n.s20 {\n  padding: 12px;\n  margin: var(--space-2);\n}\n\n.s21 {\n  padding: 16px;\n  margin: var(--space-2);\n}\n\n.odd {\n  padding: 13px;\n}\n", path: "layout.css", files: { "tokens.css": ":root {\n  --space-1: 4px;\n  --space-2: 8px;\n  --space-3: 12px;\n  --space-4: 16px;\n  --space-5: 24px;\n  --space-6: 32px;\n}\n" }, ownProject: true },
      ],
    },
  },
  'styles/undefined-class': {
    input: ['styles-css'],
    resolvable: true,
    message: 'Class "{class}" was not found in any read stylesheet or utility set.',
    docs: 'styles/undefined-class',
    thresholds: [],
    samples: {
      valid: [
        { code: "/** A card. */\nimport './styles.css';\nexport function Card({ title }: { title: string }) {\n  return <div className=\"card\"><h2 className=\"card-title\">{title}</h2></div>;\n}\n", path: "Card.tsx", files: { "styles.css": ".card {\n  display: flex;\n}\n\n.card-title {\n  font-weight: 600;\n}\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** A card. */\nimport './styles.css';\nexport function Card({ title }: { title: string }) {\n  return <div className=\"crad\"><h2 className=\"card-title\">{title}</h2></div>;\n}\n", path: "Card.tsx", files: { "styles.css": ".card {\n  display: flex;\n}\n\n.card-title {\n  font-weight: 600;\n}\n" }, ownProject: true, resolution: { action: "use-defined-class", summary: "Rename \"crad\" to the defined class \"card\" (defined in src/styles.css).", symbols: ["card"] } },
      ],
    },
  },
  // Spec 59 — `styles/undefined-class-disabled` moved off the severity ladder
  // to the coverage-diagnostics channel (`CoverageDiagnostic`, kind
  // `undefined-class-disabled`). A Tailwind probe failure (with a Tailwind
  // config present) disables undefined-class detection — a tool-side "couldn't
  // do its job", not a defect. The registry entry is removed so coverage never
  // asserts the tool checked something it no longer checks as a finding.
  'styles/token-bypass': {
    input: ['styles-css'],
    resolvable: false,
    message: 'Token bypass: raw value "{value}" used instead of a design token.',
    docs: 'styles/token-bypass',
    thresholds: [],
    samples: {
      valid: [
        { code: ".btn {\n  background: var(--color-bg);\n}\n", path: "button.css", files: { "tokens.css": ":root {\n  --color-bg: #ffffff;\n  --color-text: #1f2937;\n}\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: ".btn {\n  background: #ffffff;\n}\n", path: "button.css", files: { "tokens.css": ":root {\n  --color-bg: #ffffff;\n  --color-text: #1f2937;\n}\n" }, ownProject: true },
      ],
    },
  },
  'styles/mechanism-fragmentation': {
    input: ['styles-css'],
    resolvable: false,
    message: 'Styling mechanism fragmented across {count} mechanisms.',
    docs: 'styles/mechanism-fragmentation',
    thresholds: ['mechanismFragmentationMinMechanisms'],
    samples: {
      valid: [
        { code: "/** A header. */\nimport './header.css';\nexport function Header() {\n  return <header className=\"header\"><span className=\"logo\">Logo</span></header>;\n}\n", path: "Header.tsx", files: { "header.css": ".header {\n  padding-top: 8px;\n}\n\n.logo {\n  padding-top: 8px;\n}\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** A header. */\nimport './header.css';\nexport function Header() {\n  return <header className=\"header pt-[8px]\"><span style={{ paddingTop: '8px' }}>Logo</span></header>;\n}\n", path: "Header.tsx", files: { "header.css": ".header {\n  padding-top: 8px;\n}\n" }, ownProject: true },
      ],
    },
  },
  'styles/mechanism-mixing': {
    input: ['styles-css'],
    resolvable: false,
    message: 'Mixing styling mechanisms in one file.',
    docs: 'styles/mechanism-mixing',
    thresholds: [],
    samples: {
      valid: [
        { code: "/** A banner. */\nexport function Banner() {\n  return <div className=\"pt-[8px] text-red-500\" style={{ margin: '4px' }}>Hi</div>;\n}\n", path: "Banner.tsx", files: {  }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** A banner. */\nimport styled from 'styled-components';\n\nconst Wrap = styled.div`\n  color: red;\n`;\n\nexport function Banner() {\n  return <Wrap className=\"pt-[8px]\" style={{ margin: '4px' }}>Hi</Wrap>;\n}\n", path: "Banner.tsx", files: {  }, ownProject: true },
      ],
    },
  },
  'styles/declaration-set-similarity': {
    input: ['styles-css'],
    resolvable: false,
    message: 'Declaration set similar to another block ({similarity}%).',
    docs: 'styles/declaration-set-similarity',
    thresholds: ['declarationSetMinDeclarations', 'declarationSetSimilarityThreshold'],
    samples: {
      valid: [
        { code: '.a { color: red; margin: 0; padding: 1px; border: 0; }', nearMiss: true },
      ],
      invalid: [
        { code: '.a { color: red; margin: 0; padding: 1px; border: 0; }\n.b { color: red; margin: 0; padding: 1px; border: 0; }' },
      ],
    },
  },
  'styles/z-index-sprawl': {
    input: ['styles-css'],
    resolvable: false,
    message: 'Z-index sprawl: {count} distinct z-index values.',
    docs: 'styles/z-index-sprawl',
    thresholds: ['zIndexMaxDistinct'],
    samples: {
      valid: [
        { code: ".header {\n  z-index: 10;\n}\n\n.modal {\n  z-index: 20;\n}\n\n.toast {\n  z-index: 30;\n}\n", path: "layers.css", files: {  }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: ".layer-0 {\n  z-index: 1;\n}\n\n.layer-1 {\n  z-index: 5;\n}\n\n.layer-2 {\n  z-index: 10;\n}\n\n.layer-3 {\n  z-index: 50;\n}\n\n.layer-4 {\n  z-index: 99;\n}\n\n.layer-5 {\n  z-index: 100;\n}\n\n.layer-6 {\n  z-index: 999;\n}\n\n.layer-7 {\n  z-index: 9999;\n}\n\n", path: "layers.css", files: {  }, ownProject: true },
      ],
    },
  },
  'styles/z-index-singleton': {
    input: ['styles-css'],
    resolvable: false,
    message: 'Z-index value "{value}" appears only once.',
    docs: 'styles/z-index-singleton',
    thresholds: [],
    samples: {
      valid: [
        { code: ".layer-0 {\n  z-index: 10;\n}\n\n.layer-1 {\n  z-index: 10;\n}\n\n.layer-2 {\n  z-index: 20;\n}\n\n.layer-3 {\n  z-index: 20;\n}\n\n.layer-4 {\n  z-index: 30;\n}\n\n.layer-5 {\n  z-index: 30;\n}\n\n", path: "layers.css", files: {  }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: ".layer-0 {\n  z-index: 10;\n}\n\n.layer-1 {\n  z-index: 10;\n}\n\n.layer-2 {\n  z-index: 20;\n}\n\n.layer-3 {\n  z-index: 20;\n}\n\n.layer-4 {\n  z-index: 99;\n}\n\n", path: "layers.css", files: {  }, ownProject: true },
      ],
    },
  },

  // ── conventions ──────────────────────────────────────────────────────────
  'conventions/usage-pair': {
    input: ['function-index'],
    resolvable: true,
    message: '{pct}% of `{antecedent}` callers also call `{consequent}`.',
    docs: 'conventions/usage-pair',
    thresholds: ['pairConfidence'],
    samples: {
      valid: [
        { code: "/** Counts widgets. */\nimport { connect } from './db';\n\nexport function countWidgets(): number {\n  const conn = connect();\n  const total = conn.count('widgets');\n  conn.release();\n  return total;\n}\n", path: "widget.ts", files: CONVENTION_PAIR_CORPUS, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** Counts widgets. */\nimport { connect } from './db';\n\nexport function countWidgets(): number {\n  const conn = connect();\n  return conn.count('widgets');\n}\n", path: "widget.ts", files: CONVENTION_PAIR_CORPUS, ownProject: true, resolution: { action: "call-companion", summary: "Add a call to the companion function `conn.release` in `countWidgets` — 96% of `connect` callers also call it.", symbols: ["conn.release", "connect"] } },
      ],
    },
  },
  'conventions/import-form': {
    input: ['function-index'],
    resolvable: false,
    message: 'Import form mismatch: use {form} for "{source}".',
    docs: 'conventions/import-form',
    thresholds: ['modeShare', 'minCorpus'],
    samples: {
      valid: [
        { code: "/** The widget file path. */\nimport { join } from 'node:path';\n\nexport function widgetPath(dir: string): string { return join(dir, 'widget'); }\n", path: "widget.ts", files: CONVENTION_IMPORT_CORPUS, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** The widget file path. */\nimport * as path from 'node:path';\n\nexport function widgetPath(dir: string): string { return path.join(dir, 'widget'); }\n", path: "widget.ts", files: CONVENTION_IMPORT_CORPUS, ownProject: true },
      ],
    },
  },
  'conventions/error-handling': {
    input: ['function-index'],
    resolvable: false,
    message: 'Error-handling convention mismatch: {detail}.',
    docs: 'conventions/error-handling',
    thresholds: ['modeShare', 'minCorpus'],
    samples: {
      valid: [
        { code: "/** Fetches one widget. */\ndeclare function fetchJson(url: string): Promise<unknown>;\nexport async function fetchWidget(id: string): Promise<unknown> {\n  try {\n    return await fetchJson('/widgets/' + id);\n  } catch (err) {\n    console.error(err);\n    return null;\n  }\n}\n", path: "widget.ts", files: CONVENTION_ERROR_CORPUS, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** Fetches one widget. */\ndeclare function fetchJson(url: string): Promise<unknown>;\nexport async function fetchWidget(id: string): Promise<unknown> {\n  return fetchJson('/widgets/' + id).catch((err) => {\n    console.error(err);\n    return null;\n  });\n}\n", path: "widget.ts", files: CONVENTION_ERROR_CORPUS, ownProject: true },
      ],
    },
  },
  'conventions/export-shape': {
    input: ['function-index'],
    resolvable: false,
    message: 'Export shape mismatch: {detail}.',
    docs: 'conventions/export-shape',
    thresholds: ['modeShare', 'minCorpus'],
    samples: {
      valid: [
        { code: "/** Loads one widget. */\nexport function loadWidget(id: string): string { return id; }\n", path: "widget.ts", files: CONVENTION_NAMING_CORPUS, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** Loads one widget. */\nexport default function loadWidget(id: string): string { return id; }\n", path: "widget.ts", files: CONVENTION_NAMING_CORPUS, ownProject: true },
      ],
    },
  },
  'conventions/naming': {
    input: ['function-index'],
    resolvable: false,
    message: 'Naming convention mismatch: {detail}.',
    docs: 'conventions/naming',
    thresholds: ['modeShare', 'minCorpus'],
    samples: {
      valid: [
        { code: "/** Loads one widget. */\nexport function loadWidget(id: string): string { return id; }\n", path: "widget.ts", files: CONVENTION_NAMING_CORPUS, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "/** Loads one widget. */\nexport function load_widget(id: string): string { return id; }\n", path: "widget.ts", files: CONVENTION_NAMING_CORPUS, ownProject: true },
      ],
    },
  },

  // ── cross-domain (CrossDomainAnalyzer) ────────────────────────────────────
  'cross-domain/written-never-read': {
    input: ['schema_usage', 'functions'],
    resolvable: false,
    message: 'Table "{table}" is written but never read.',
    docs: 'cross-domain/written-never-read',
    thresholds: [],
    samples: {
      valid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** record. */\nexport function record(id: string): void {\n  db.prepare('INSERT INTO audit_log (id, action) VALUES (?, ?)').run(id, 'login');\n}\n\n/** history. */\nexport function history(id: string): void {\n  db.prepare('SELECT id, action FROM audit_log WHERE id = ?').all(id);\n}\n\n", path: "audit.ts", files: { "schema.sql": AUDIT_LOG_DDL }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** record. */\nexport function record(id: string): void {\n  db.prepare('INSERT INTO audit_log (id, action) VALUES (?, ?)').run(id, 'login');\n}\n\n", path: "audit.ts", files: { "schema.sql": AUDIT_LOG_DDL }, ownProject: true },
      ],
    },
  },
  'cross-domain/read-never-written': {
    input: ['schema_usage', 'functions'],
    resolvable: false,
    message: 'Table "{table}" is read but never written.',
    docs: 'cross-domain/read-never-written',
    thresholds: [],
    samples: {
      valid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** history. */\nexport function history(id: string): void {\n  db.prepare('SELECT id, action FROM audit_log WHERE id = ?').all(id);\n}\n\n/** record. */\nexport function record(id: string): void {\n  db.prepare('INSERT INTO audit_log (id, action) VALUES (?, ?)').run(id, 'login');\n}\n\n", path: "audit.ts", files: { "schema.sql": AUDIT_LOG_DDL }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** history. */\nexport function history(id: string): void {\n  db.prepare('SELECT id, action FROM audit_log WHERE id = ?').all(id);\n}\n\n", path: "audit.ts", files: { "schema.sql": AUDIT_LOG_DDL }, ownProject: true },
      ],
    },
  },
  'cross-domain/multi-table-write': {
    input: ['schema_usage', 'functions'],
    resolvable: false,
    message: 'Function writes to {count} distinct tables.',
    docs: 'cross-domain/multi-table-write',
    thresholds: ['schemaLifecycle.txnTableMax'],
    samples: {
      valid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** placeOrder. */\nexport function placeOrder(id: string): void {\n  db.transaction(() => {\n    db.prepare('INSERT INTO orders (id, order_id) VALUES (?, ?)').run(id, id);\n    db.prepare('INSERT INTO order_items (id, order_id) VALUES (?, ?)').run(id, id);\n    db.prepare('INSERT INTO invoices (id, order_id) VALUES (?, ?)').run(id, id);\n    db.prepare('INSERT INTO payments (id, order_id) VALUES (?, ?)').run(id, id);\n    db.prepare('INSERT INTO shipments (id, order_id) VALUES (?, ?)').run(id, id);\n  })();\n}\n\n/** read_orders. */\nexport function read_orders(id: string): void {\n  db.prepare('SELECT id FROM orders WHERE order_id = ?').all(id);\n}\n\n/** read_order_items. */\nexport function read_order_items(id: string): void {\n  db.prepare('SELECT id FROM order_items WHERE order_id = ?').all(id);\n}\n\n/** read_invoices. */\nexport function read_invoices(id: string): void {\n  db.prepare('SELECT id FROM invoices WHERE order_id = ?').all(id);\n}\n\n/** read_payments. */\nexport function read_payments(id: string): void {\n  db.prepare('SELECT id FROM payments WHERE order_id = ?').all(id);\n}\n\n/** read_shipments. */\nexport function read_shipments(id: string): void {\n  db.prepare('SELECT id FROM shipments WHERE order_id = ?').all(id);\n}\n\n", path: "orders.ts", files: { "schema.sql": "CREATE TABLE orders (id TEXT PRIMARY KEY, order_id TEXT NOT NULL);\nCREATE TABLE order_items (id TEXT PRIMARY KEY, order_id TEXT NOT NULL);\nCREATE TABLE invoices (id TEXT PRIMARY KEY, order_id TEXT NOT NULL);\nCREATE TABLE payments (id TEXT PRIMARY KEY, order_id TEXT NOT NULL);\nCREATE TABLE shipments (id TEXT PRIMARY KEY, order_id TEXT NOT NULL);\n" }, ownProject: true, nearMiss: true },
      ],
      invalid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** placeOrder. */\nexport function placeOrder(id: string): void {\n  db.prepare('INSERT INTO orders (id, order_id) VALUES (?, ?)').run(id, id);\n  db.prepare('INSERT INTO order_items (id, order_id) VALUES (?, ?)').run(id, id);\n  db.prepare('INSERT INTO invoices (id, order_id) VALUES (?, ?)').run(id, id);\n  db.prepare('INSERT INTO payments (id, order_id) VALUES (?, ?)').run(id, id);\n  db.prepare('INSERT INTO shipments (id, order_id) VALUES (?, ?)').run(id, id);\n}\n\n/** read_orders. */\nexport function read_orders(id: string): void {\n  db.prepare('SELECT id FROM orders WHERE order_id = ?').all(id);\n}\n\n/** read_order_items. */\nexport function read_order_items(id: string): void {\n  db.prepare('SELECT id FROM order_items WHERE order_id = ?').all(id);\n}\n\n/** read_invoices. */\nexport function read_invoices(id: string): void {\n  db.prepare('SELECT id FROM invoices WHERE order_id = ?').all(id);\n}\n\n/** read_payments. */\nexport function read_payments(id: string): void {\n  db.prepare('SELECT id FROM payments WHERE order_id = ?').all(id);\n}\n\n/** read_shipments. */\nexport function read_shipments(id: string): void {\n  db.prepare('SELECT id FROM shipments WHERE order_id = ?').all(id);\n}\n\n", path: "orders.ts", files: { "schema.sql": "CREATE TABLE orders (id TEXT PRIMARY KEY, order_id TEXT NOT NULL);\nCREATE TABLE order_items (id TEXT PRIMARY KEY, order_id TEXT NOT NULL);\nCREATE TABLE invoices (id TEXT PRIMARY KEY, order_id TEXT NOT NULL);\nCREATE TABLE payments (id TEXT PRIMARY KEY, order_id TEXT NOT NULL);\nCREATE TABLE shipments (id TEXT PRIMARY KEY, order_id TEXT NOT NULL);\n" }, ownProject: true },
      ],
    },
  },
  'cross-domain/no-validator-reachable': {
    input: ['schema_usage', 'functions'],
    resolvable: false,
    message: 'No validator reachable within BFS depth: {detail}.',
    docs: 'cross-domain/no-validator-reachable',
    thresholds: [],
    samples: {
      valid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\nimport { validateOrder } from './validate';\n\n/** draftOrder. */\nexport function draftOrder(id: string): void {\n  validateOrder(id);\n  db.prepare('INSERT INTO orders (id, status) VALUES (?, ?)').run(id, 'draftOrder');\n}\n\n", path: "draftOrder.ts", files: { "validate.ts": "/** Throws when an order is malformed. */\nexport function validateOrder(id: string): void {\n  if (!id) throw new Error('order id required');\n}\n", "schema.sql": "CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL);\n", "read.ts": "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** listOrders. */\nexport function listOrders(id: string): void {\n  db.prepare('SELECT id, status FROM orders WHERE id = ?').all(id);\n}\n\n", "createOrder.ts": "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\nimport { validateOrder } from './validate';\n\n/** createOrder. */\nexport function createOrder(id: string): void {\n  validateOrder(id);\n  db.prepare('INSERT INTO orders (id, status) VALUES (?, ?)').run(id, 'createOrder');\n}\n\n", "importOrder.ts": "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\nimport { validateOrder } from './validate';\n\n/** importOrder. */\nexport function importOrder(id: string): void {\n  validateOrder(id);\n  db.prepare('INSERT INTO orders (id, status) VALUES (?, ?)').run(id, 'importOrder');\n}\n\n", "cloneOrder.ts": "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\nimport { validateOrder } from './validate';\n\n/** cloneOrder. */\nexport function cloneOrder(id: string): void {\n  validateOrder(id);\n  db.prepare('INSERT INTO orders (id, status) VALUES (?, ?)').run(id, 'cloneOrder');\n}\n\n", "restoreOrder.ts": "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\nimport { validateOrder } from './validate';\n\n/** restoreOrder. */\nexport function restoreOrder(id: string): void {\n  validateOrder(id);\n  db.prepare('INSERT INTO orders (id, status) VALUES (?, ?)').run(id, 'restoreOrder');\n}\n\n" }, ownProject: true, nearMiss: true, config: { "cross-domain": { validatorBypass: { validators: ["validateOrder"], minCorpus: 3, modeShare: 0.75, depth: 3 } } } },
      ],
      invalid: [
        { code: "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\nimport { validateOrder } from './validate';\n\n/** draftOrder. */\nexport function draftOrder(id: string): void {\n  db.prepare('INSERT INTO orders (id, status) VALUES (?, ?)').run(id, 'draftOrder');\n}\n\n", path: "draftOrder.ts", files: { "validate.ts": "/** Throws when an order is malformed. */\nexport function validateOrder(id: string): void {\n  if (!id) throw new Error('order id required');\n}\n", "schema.sql": "CREATE TABLE orders (id TEXT PRIMARY KEY, status TEXT NOT NULL);\n", "read.ts": "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\n/** listOrders. */\nexport function listOrders(id: string): void {\n  db.prepare('SELECT id, status FROM orders WHERE id = ?').all(id);\n}\n\n", "createOrder.ts": "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\nimport { validateOrder } from './validate';\n\n/** createOrder. */\nexport function createOrder(id: string): void {\n  validateOrder(id);\n  db.prepare('INSERT INTO orders (id, status) VALUES (?, ?)').run(id, 'createOrder');\n}\n\n", "importOrder.ts": "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\nimport { validateOrder } from './validate';\n\n/** importOrder. */\nexport function importOrder(id: string): void {\n  validateOrder(id);\n  db.prepare('INSERT INTO orders (id, status) VALUES (?, ?)').run(id, 'importOrder');\n}\n\n", "cloneOrder.ts": "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\nimport { validateOrder } from './validate';\n\n/** cloneOrder. */\nexport function cloneOrder(id: string): void {\n  validateOrder(id);\n  db.prepare('INSERT INTO orders (id, status) VALUES (?, ?)').run(id, 'cloneOrder');\n}\n\n", "restoreOrder.ts": "import Database from 'better-sqlite3';\n\nconst db = new Database('app.db');\n\nimport { validateOrder } from './validate';\n\n/** restoreOrder. */\nexport function restoreOrder(id: string): void {\n  validateOrder(id);\n  db.prepare('INSERT INTO orders (id, status) VALUES (?, ?)').run(id, 'restoreOrder');\n}\n\n" }, ownProject: true, config: { "cross-domain": { validatorBypass: { validators: ["validateOrder"], minCorpus: 3, modeShare: 0.75, depth: 3 } } } },
      ],
    },
  },
  'cross-domain/uncovered-risk': {
    input: ['schema_usage', 'functions'],
    resolvable: false,
    message: 'Uncovered risk: {detail}.',
    docs: 'cross-domain/uncovered-risk',
    thresholds: [],
    samples: {
      valid: [
        { code: '// risk mitigated by guard', nearMiss: true },
      ],
      invalid: [
        { code: '// risk present with no mitigation' },
      ],
    },
  },

  // ── security (UniversalSecurityAnalyzer) — Spec 61 R6 ─────────────────────
  'command-injection-risk': {
    input: ['files'],
    resolvable: true,
    message: 'Unsafe process invocation: {method} is passed a command built by interpolation/concatenation.',
    docs: 'command-injection-risk',
    thresholds: [],
    samples: {
      valid: [
        { code: "execFileSync('git', ['diff', '--name-only', ref])", nearMiss: true },
      ],
      invalid: [
        { code: "execSync(`git diff --name-only ${ref}`)", resolution: { action: "use-argv-array", summary: "Replace execSync with an argv-array form (execFileSync/spawn) whose command is a string literal and whose arguments are separate array elements, so no shell interprets them.", symbols: ["execSync"] } },
      ],
    },
  },
  'dynamic-require-of-project-path': {
    input: ['files'],
    resolvable: true,
    message: 'Dynamic require/import of a project config path: {path}.',
    docs: 'dynamic-require-of-project-path',
    thresholds: [],
    samples: {
      valid: [
        { code: "import('./builtin-helper.js')", nearMiss: true },
        { code: "require('tailwindcss')", nearMiss: true },
      ],
      invalid: [
        { code: "require(configPath)", resolution: { action: "static-config-extraction", summary: "Replace the dynamic require/import with static extraction (read the source and extract the literal export) so a project-supplied config is never executed.", symbols: ["require"] } },
      ],
    },
  },
  'unescaped-html-interpolation': {
    input: ['files'],
    resolvable: true,
    message: 'Unescaped HTML interpolation: {field} is inserted into an HTML template without an escaping call.',
    docs: 'unescaped-html-interpolation',
    thresholds: [],
    samples: {
      valid: [
        {
          // Same sink (`.innerHTML`) + same member-access interpolation, but the
          // value is escape-wrapped — the fix, not the finding. The old near-miss
          // (`const html = ...` with no sink) "passed" only because there was no
          // sink to read.
          code: 'el.innerHTML = `<p>${escapeHtml(user.name)}</p>`;',
          nearMiss: true,
        },
      ],
      invalid: [
        {
          // Needs BOTH a sink (`.innerHTML` assignment) and a member-expression
          // interpolation (`user.name`, not a bare identifier). The old sample
          // (`const html = `${userName}``) had neither, so it never emitted.
          code: 'el.innerHTML = `<p>${user.name}</p>`;',
          resolution: { action: "escape-html-interpolation", summary: "Wrap the name interpolation in an escaping call (e.g. ${escapeHtml(name)}) before it reaches the HTML template.", symbols: ["name"] },
        },
      ],
    },
  },
};

/**
 * A violation in the loose shape the gate code handles (a Violation with the
 * transitional `rule` field still present).
 */
interface ViolationLike {
  rule?: string;
}

/**
 * Resolve a violation to its canonical {@link RuleRegistryEntry}, if any.
 *
 * Every migrated rule is re-emitted into the result with `rule` set to its
 * canonical registry id (the both-paths split, Spec 68 §11.1), so the registry
 * is a direct lookup by that id — no analyzer/field indirection remains.
 *
 * Invariant violations (user-defined rule IDs) have no registry entry and
 * return `undefined`. They still gate (Spec 45 R1) — the gate blocks on every
 * finding at a blocking severity; the registry only determines whether a
 * missing resolution is a recorded gap.
 */
export function getViolationRuleEntry(v: ViolationLike): Readonly<RuleRegistryEntry> | undefined {
  if (!v.rule) return undefined;
  return RULE_REGISTRY[v.rule];
}

/**
 * The registry fields a rule definition spreads into itself: its message,
 * docs, threshold keys and samples, and the thresholds' rationale when the
 * entry states one.
 *
 * @param id - The rule ID.
 * @returns Those fields of the rule's registry entry.
 */
export function registryFields(
  id: string,
): Pick<RuleRegistryEntry, 'message' | 'docs' | 'thresholds' | 'samples' | 'thresholdRationale'> {
  const m = RULE_REGISTRY[id];
  if (!m) throw new Error(`No registry entry for rule "${id}": add it to RULE_REGISTRY.`);
  return {
    message: m.message,
    docs: m.docs,
    thresholds: m.thresholds,
    samples: m.samples,
    ...(m.thresholdRationale !== undefined && { thresholdRationale: m.thresholdRationale }),
  };
}
