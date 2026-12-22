/**
 * Spec 68 §3.2 — the DRY rules, migrated to `analyze(ctx)`.
 *
 * `duplicate-import` re-homes `UniversalDRYAnalyzer.checkDuplicateImports`:
 * group the `imports` fact by `(file, source)` and flag any source imported more
 * than once within a single file, anchored at the first import's location. The
 * legacy detector ran per AST, so the `(file, …)` grouping is load-bearing — two
 * files importing the same module once are not duplicates. The message and the
 * first-import anchoring are verbatim from `checkDuplicateImports`; `symbol`
 * carries the module source exactly as the legacy `createViolation` set
 * `functionName` to it.
 *
 * `duplicate-string-literal` re-homes `checkDuplicateStrings`: group the
 * `string-literals` fact by `(file, value)` and flag any raw string text that
 * appears more than twice within a single file, anchored at the first
 * occurrence. The same per-file grouping holds here (the legacy detector ran
 * per AST), and `value` is the raw `getNodeText` (quotes included) so a
 * `'…'` and `"…"` literal are distinct values — the same key the legacy code
 * compared.
 *
 * The three block rules (`dry/duplicate`, `dry/structural-similarity`,
 * `dry/similar-expression`) read the `code-block` fact — blocks and shape
 * fragments the `codeBlocks.ts` producer extracted from the AST. They re-home
 * `reportExactDuplicates` / `reportStructuralDuplicates` /
 * `reportExpressionSimilarities` over the projected data. The legacy
 * `analyzeAST` ran **once per file**, so each rule partitions the corpus fact by
 * `file` and runs its filter → dedupe → compare within one file (a block in file
 * A is never compared against a block in file B).
 *
 * Lua (`lua` producers in `luaDuplication.ts`) is read by two of these rules,
 * `duplicate-string-literal` and `dry/duplicate`, and unlike TS it is compared
 * ACROSS files: a Lua addon shares one namespace table across its files, and
 * the copy that drifts is the one in the other file. The Lua arms skip test
 * files (busted's `*_spec.lua` / `spec/`) and the dry `excludePatterns`. The
 * other rules reading `string-literals` / `code-block` do not declare `lua` and
 * skip Lua files (`perFileGroups`, `detectDuplicateStringLiteral`).
 *
 * `dry/diverging-clone` is the cross-run pair-tracking pass (Spec 13 R5): it
 * reads the `clone-pair-history` fact — the `dry_pair_history` similarity series
 * the DRY bundle seeds each run — and flags a pair whose similarity has fallen by
 * `divergenceThreshold` for `divergenceRuns` consecutive runs. It re-homes the
 * legacy auditRunner Phase 2 divergence pass verbatim, over the grouped fact.
 */

import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, ClonePairHistoryFact, ThresholdValues } from '../types.js';
import type { ImportFact } from '../../facts/imports.js';
import type { StringLiteralFact } from '../../facts/literals.js';
import type { CodeBlockFact, CodeBlockBlock, CodeBlockFragment } from '../../facts/codeBlocks.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { compileGlobList } from '../../utils/globLists.js';
import { groupsDuplicatesAcrossFiles } from '../languagePolicy.js';
import * as crypto from 'crypto';

const DISMISS = 'dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).';

const META = RULE_REGISTRY['duplicate-import'];
const STRING_META = RULE_REGISTRY['duplicate-string-literal'];
const DUP_META = RULE_REGISTRY['dry/duplicate'];
const STRUCT_META = RULE_REGISTRY['dry/structural-similarity'];
const EXPR_META = RULE_REGISTRY['dry/similar-expression'];
const DIVERGING_META = RULE_REGISTRY['dry/diverging-clone'];

/** The shared declaration for the one import-servable DRY rule. */
const DRY_NEEDS = declareNeeds({
  typescript: { reads: ['imports'] },
  go: { inapplicable: 'compiler-rejects' },
  lua: { unsupported: true },
});
type DryNeeds = typeof DRY_NEEDS;

/** The declaration for the string-literal-servable DRY rule (TS per file, Lua
 *  across files). */
const STRING_LITERAL_NEEDS = declareNeeds({
  typescript: { reads: ['string-literals'] },
  go: { reads: ['string-literals'] },
  lua: { reads: ['string-literals'] },
});
type StringLiteralNeeds = typeof STRING_LITERAL_NEEDS;

/** The declaration for `dry/duplicate`, which also reads Lua blocks. */
const DUPLICATE_BLOCK_NEEDS = declareNeeds({
  typescript: { reads: ['code-block'] },
  go: { reads: ['code-block'] },
  lua: { reads: ['code-block'] },
});
type DuplicateBlockNeeds = typeof DUPLICATE_BLOCK_NEEDS;

/** The declaration for the near-clone rules (`dry/structural-similarity`,
 *  `dry/similar-expression`): every language whose producer emits block
 *  skeletons and object fragments. Lua emits table constructors as object
 *  fragments, but no call chains. */
const CODE_BLOCK_NEEDS = declareNeeds({
  typescript: { reads: ['code-block'] },
  go: { reads: ['code-block'] },
  lua: { reads: ['code-block'] },
});
type CodeBlockNeeds = typeof CODE_BLOCK_NEEDS;

/** The declaration for the clone-pair-history-servable DRY rule. */
const CLONE_PAIR_NEEDS = declareNeeds({
  typescript: { reads: ['clone-pair-history'] },
  go: { reads: ['clone-pair-history'] },
  lua: { reads: ['clone-pair-history'] },
});
type ClonePairNeeds = typeof CLONE_PAIR_NEEDS;

/** Re-homes `checkDuplicateImports`, grouping per file and per import *kind*.
 *
 *  A TypeScript `import type { X } from 'm'` beside `import { Y } from 'm'` is
 *  NOT a duplicate: the type-only import is a separate declaration kind (it
 *  erases at compile time and emits no runtime binding), so the two statements
 *  never collide. Only repeats within one kind — two value imports, or two
 *  type-only imports — of the same module are duplicates. */
function detectDuplicateImport(facts: readonly ImportFact[]): Finding[] {
  const byFile = new Map<
    string,
    Map<string, { source: string; typeOnly: boolean; locs: { line: number; column: number; bindings?: ImportFact['bindings'] }[] }>
  >();
  for (const imp of facts) {
    // The `imports` fact is shared with the Go `import-organization`/`import-style`
    // rules (a mixed corpus concatenates both producers' output). This rule is
    // TS/JS-only: the Go producer always sets `alias` (null for an unnamed
    // import), the TS producer leaves it absent, so `alias !== undefined` marks
    // a Go import and it is skipped here.
    if (imp.alias !== undefined) continue;
    // The kind discriminant: a type-only import and a value import of the same
    // module key differently, so they never read as duplicates of each other.
    const key = imp.source + '\u0000' + (imp.isTypeOnly ? 'type' : 'value');
    let fileMap = byFile.get(imp.file);
    if (!fileMap) {
      fileMap = new Map();
      byFile.set(imp.file, fileMap);
    }
    const entry = fileMap.get(key) ?? { source: imp.source, typeOnly: !!imp.isTypeOnly, locs: [] };
    entry.locs.push({ line: imp.line, column: imp.column, bindings: imp.bindings });
    fileMap.set(key, entry);
  }

  const findings: Finding[] = [];
  for (const [file, fileMap] of byFile) {
    for (const { source, typeOnly, locs } of fileMap.values()) {
      if (locs.length <= 1) continue;
      const lines = locs.map((l) => l.line);
      const merged = mergedImport(source, typeOnly, locs.map((l) => l.bindings));
      findings.push({
        ruleId: 'duplicate-import',
        severity: 'high',
        message: `Module "${source}" is imported ${locs.length} times, on lines ${listLines(lines)}`,
        suggestion: merged
          ? `Merge the imports on lines ${listLines(lines)} into one: \`${merged}\`.`
          : `Merge the imports on lines ${listLines(lines)} into one import statement for "${source}".`,
        file,
        line: locs[0].line,
        column: locs[0].column,
        symbol: source,
      });
    }
  }
  return findings;
}

/** A literal as written (its quotes are part of the value), cut to 40
 *  characters with an ellipsis inside the quotes. */
function shownLiteral(value: string): string {
  if (value.length <= 42) return value;
  const quote = /^['"`]/.test(value) ? value[0] : '';
  return `${value.slice(0, 40)}…${quote}`;
}

/** `3 and 7`, `3, 7 and 9`. */
function listLines(lines: readonly number[]): string {
  return lines.length <= 1 ? lines.join('') : `${lines.slice(0, -1).join(', ')} and ${lines[lines.length - 1]}`;
}

/**
 * The one statement the duplicate imports merge into, or null when they can't
 * be written as one: a namespace import (`* as ns`) can't share a statement
 * with named imports, two different default names can't share one, a
 * type-only import can't carry both a default and named bindings, and an
 * import with no recorded bindings (a side-effect import) has nothing to merge.
 */
function mergedImport(source: string, typeOnly: boolean, all: readonly (ImportFact['bindings'] | undefined)[]): string | null {
  if (all.some((b) => !b || b.namespace !== null || (b.default === null && b.named.length === 0))) return null;
  const defaults = [...new Set(all.map((b) => b?.default).filter((d): d is string => !!d))];
  if (defaults.length > 1) return null;
  const named = [...new Set(all.flatMap((b) => b?.named ?? []))];
  // TypeScript: a type-only import names a default or named bindings, not both.
  if (typeOnly && defaults.length > 0 && named.length > 0) return null;
  const clause = [defaults[0], named.length > 0 ? `{ ${named.join(', ')} }` : undefined].filter(Boolean).join(', ');
  return `import ${typeOnly ? 'type ' : ''}${clause} from '${source}'`;
}

/**
 * A single identifier-like token is code *vocabulary*, not a duplicated *value*:
 * `'typescript'`, `'function_declaration'`, `'conventions/usage-pair'`,
 * `'margin-top'` name concepts in the code's own vocabulary (a format name, a
 * tree-sitter node type, a rule id, a CSS property) and are correct to repeat
 * inline — extracting them to a constant adds indirection, not clarity. A magic
 * string worth naming is a value with *content*: whitespace (a message, a query,
 * a sentence) or punctuation outside the slug set (an email, a URL, a format
 * string). This is the precision boundary the legacy `checkDuplicateStrings`
 * lacked — it flagged any repeated string, so a code-analysis tool's own source
 * (full of node-type and fact-name literals) read as hundreds of false positives.
 */
const VOCABULARY_TOKEN = /^[A-Za-z_$][A-Za-z0-9_$./:-]*$/;

/** A relative module specifier (`'./x.js'`, `'../x.js'`) names a file, not a value. */
const RELATIVE_MODULE = /^\.\.?\//;

/** A CLI flag/option spec (`--overwrite`, `-p, --path <path>`, `--limit <n>`):
 *  the commander `.option()` signature string, repeated verbatim across the
 *  option definition, help text and docs. A flag *name* (with an optional
 *  `<arg>`/`[arg]` placeholder), not a duplicated value — extracting it to a
 *  constant adds indirection, not clarity (the same rationale as a vocabulary
 *  token). */
const CLI_OPTION = /^--?[A-Za-z][\w-]*(?:, --?[A-Za-z][\w-]*)*(?:\s+<[^>]+>|\s+\[[^\]]+\])*$/;

/** A decorative separator — a run of box-drawing/punctuation with no alphanumeric
 *  content (`════…`, `──…`). Pure presentation, never a value worth extracting. */
const SEPARATOR_ONLY = /^[^A-Za-z0-9]*$/;

/** A dotted/versioned name or IP literal (`.codeauditor.json`, `127.0.0.1`,
 *  `v1.2.3`): an identifier-like token whose first character is a digit or dot
 *  rather than a letter, so `VOCABULARY_TOKEN` (which starts `[A-Za-z_$]`) misses
 *  it. A filename or constant address is a *name*, not a duplicated value. */
const DOTTED_NAME = /^\.?[A-Za-z0-9_$][A-Za-z0-9_$./:-]*$/;

/** A URL route path (`/api/v1/items/{id}`, `/users/:id`, `/static/*`): the name
 *  of a route, registered once per method (GET, PUT, DELETE) and repeated in
 *  its tests and links — the same rationale as a relative module path. */
const ROUTE_PATH = /^\/[A-Za-z0-9_\-./{}:*]*$/;

/** True when a quoted literal is a *name*, not a duplicated value: a single
 *  identifier-like token (vocabulary), a relative module path, a CLI flag spec,
 *  a decorative separator, a dotted filename/IP, or a URL route path. */
function isNameLiteral(value: string): boolean {
  return isNameText(value.replace(/^['"`]/, '').replace(/['"`]$/, ''));
}

/** {@link isNameLiteral} over a literal's text without its delimiters. */
function isNameText(inner: string): boolean {
  return VOCABULARY_TOKEN.test(inner)
    || RELATIVE_MODULE.test(inner)
    || CLI_OPTION.test(inner)
    || SEPARATOR_ONLY.test(inner)
    || DOTTED_NAME.test(inner)
    || ROUTE_PATH.test(inner);
}

/** Re-homes `checkDuplicateStrings`, grouping per `(file, value)`. */
function detectDuplicateStringLiteral(facts: readonly StringLiteralFact[]): Finding[] {
  const byFile = new Map<string, Map<string, { line: number; column: number }[]>>();
  for (const lit of facts) {
    if (groupsDuplicatesAcrossFiles(lit.file)) continue; // grouped across files by its language's policy
    if (lit.value.length <= 10) continue; // non-trivial strings only
    if (isNameLiteral(lit.value)) continue; // a name (vocabulary/path), not a value
    if (lit.isFormatTemplate) continue; // a printf template its call fills, not a value
    if (lit.isDeclarationMetadata) continue; // attribute value / struct tag, not factorable code
    // A position the language's reference linter does not count: a Go call
    // argument or `+` operand (goconst), e.g. the text of errors.New("…").
    if (lit.isUncountedPosition) continue;
    // An assertion's expected value is an independent claim, not a duplicated
    // constant: extracting it would let one edit satisfy every assertion at once.
    if (lit.isAssertedExpectation) continue;
    let fileMap = byFile.get(lit.file);
    if (!fileMap) {
      fileMap = new Map();
      byFile.set(lit.file, fileMap);
    }
    const locs = fileMap.get(lit.value) ?? [];
    locs.push({ line: lit.line, column: lit.column });
    fileMap.set(lit.value, locs);
  }

  const findings: Finding[] = [];
  for (const [file, fileMap] of byFile) {
    for (const [value, locs] of fileMap) {
      if (locs.length <= 2) continue; // more than 2 occurrences
      const lines = listLines([...new Set(locs.map((l) => l.line))]);
      findings.push({
        ruleId: 'duplicate-string-literal',
        severity: 'high',
        message: `String literal ${shownLiteral(value)} appears ${locs.length} times in this file, on lines ${lines}`,
        suggestion: `Declare it once as a named constant that says what the value means, and use the constant on lines ${lines}. If the copies only happen to share text and mean different things, keep them and dismiss this finding with that reason (\`code-audit dismiss <fingerprint> --reason "…"\`).`,
        file,
        line: locs[0].line,
        column: locs[0].column,
        symbol: value.substring(0, 50),
      });
    }
  }
  return findings;
}

// ── code-block rules (the three per-file block/fragment comparisons) ─────────

/** Config surface the three block rules read (subset of `DRYAnalyzerConfig`). */
export interface DryBlockConfig {
  minLineThreshold?: number;
  similarityThreshold?: number;
  excludePatterns?: string[];
  checkExpressionSimilarity?: boolean;
  minShapeNames?: number;
}

/**
 * The defaults re-declared from `DEFAULT_DRY_CONFIG` (UniversalDRYAnalyzer.ts) —
 * the same merge the legacy `analyzeAST` did before extraction. `excludePatterns`
 * is verbatim (the test/spec/tests-dir globs). `checkStructuralSimilarity` was
 * deleted (§15 — config tunes similarity, never selects which pairs are compared);
 * `checkExpressionSimilarity` remains in the merged shape for config-surface
 * compatibility until its own deletion drops it.
 */
const DRY_BLOCK_DEFAULTS: DryBlockConfig = {
  minLineThreshold: 15,
  similarityThreshold: 0.85,
  excludePatterns: [],
  checkExpressionSimilarity: true,
  minShapeNames: 4,
};

/** Merge the (default-merged) thresholds onto the block defaults. */
export function resolveBlockConfig(t: ThresholdValues): DryBlockConfig {
  return { ...DRY_BLOCK_DEFAULTS, ...(t as Record<string, unknown>) } as DryBlockConfig;
}

/** True if the two blocks share code spans (same file + overlapping lines). */
function spansOverlap(a: CodeBlockBlock, b: CodeBlockBlock): boolean {
  if (a.file !== b.file) return false;
  return !(a.end.line < b.start.line || b.end.line < a.start.line);
}

/** Sort comparator: earliest file+line first. */
function byFileAndLine(a: CodeBlockBlock, b: CodeBlockBlock): number {
  if (a.file !== b.file) return a.file.localeCompare(b.file);
  return a.start.line - b.start.line;
}

/**
 * Deduplicate overlapping blocks (re-homed verbatim): prefer the innermost block
 * when one fully contains another, the earliest when only partially overlapping.
 */
function deduplicateBlocks(blocks: CodeBlockBlock[]): CodeBlockBlock[] {
  if (blocks.length <= 1) return blocks;

  const sorted = [...blocks].sort(byFileAndLine);
  const result: CodeBlockBlock[] = [];
  let last: CodeBlockBlock | null = null;

  for (const block of sorted) {
    if (last && last.file === block.file) {
      if (last.start.line <= block.start.line && last.end.line >= block.end.line) {
        result.pop();
        result.push(block);
        last = block;
        continue;
      }
      if (block.start.line <= last.start.line && block.end.line >= last.end.line) {
        continue;
      }
      if (!(last.end.line < block.start.line)) {
        continue;
      }
    }
    result.push(block);
    last = block;
  }
  return result;
}

/** Overlapping bigrams of a token sequence — an order-aware fingerprint.  A
 *  sequence shorter than two tokens yields no bigrams (similarity 0). */
function tokenBigrams(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i + 1 < tokens.length; i++) {
    out.push(tokens[i] + ' ' + tokens[i + 1]);
  }
  return out;
}

/** A skeleton's bigrams with each repeat numbered (`ID : ID#1`, `ID : ID#2`), so
 *  a set of them counts how often each bigram occurs: set Jaccard over these
 *  is multiset Jaccard over the bigrams. Two field-by-field literals setting 17
 *  and 11 fields share 11 of 17, not every distinct bigram. */
function countedBigrams(skeleton: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set<string>();
  for (const g of tokenBigrams(skeleton.split(/\s+/).filter(Boolean))) {
    const n = (seen.get(g) ?? 0) + 1;
    seen.set(g, n);
    out.add(`${g}#${n}`);
  }
  return out;
}

/** Jaccard similarity over the token *bigrams* of two whitespace-tokenized
 *  skeletons, [0, 1], counting repeats (`countedBigrams`). Bigrams are order-
 *  aware where a bare token SET is not, and counting them keeps a long run of
 *  one shape (a field list) from matching a short run of the same shape. */
function computeJaccardSimilarity(text1: string, text2: string): number {
  const grams1 = countedBigrams(text1);
  const grams2 = countedBigrams(text2);

  let intersection = 0;
  for (const g of grams1) {
    if (grams2.has(g)) intersection++;
  }

  const union = grams1.size + grams2.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * The configured `excludePatterns` compiled into one predicate — picomatch
 * globs matched relative to the project root, the same matcher (and the same
 * semantics) `excludePaths` uses (`compileGlobList`, fileDiscovery.ts).
 */
type ExcludeMatcher = (file: string) => boolean;

/** Compile the block config's `excludePatterns` against the project root. */
function excludeMatcher(cfg: DryBlockConfig, projectRoot: string | undefined): ExcludeMatcher {
  return compileGlobList(cfg.excludePatterns ?? [], projectRoot);
}

/** True when `outer`'s span fully contains `inner`'s span in the same file. */
function shapeSpansContain(outer: CodeBlockFragment, inner: CodeBlockFragment): boolean {
  if (outer.file !== inner.file) return false;
  const startLte =
    outer.start.line < inner.start.line ||
    (outer.start.line === inner.start.line && outer.start.column <= inner.start.column);
  const endGte =
    outer.end.line > inner.end.line ||
    (outer.end.line === inner.end.line && outer.end.column >= inner.end.column);
  return startLte && endGte;
}

/** Drop nested fragments, keeping the outermost (re-homed `dedupeShapeFragments`). */
function dedupeShapeFragments(fragments: CodeBlockFragment[]): CodeBlockFragment[] {
  const sorted = [...fragments].sort((a, b) => {
    if (a.file !== b.file) return a.file.localeCompare(b.file);
    if (a.start.line !== b.start.line) return a.start.line - b.start.line;
    if (a.start.column !== b.start.column) return a.start.column - b.start.column;
    if (a.end.line !== b.end.line) return b.end.line - a.end.line;
    return b.end.column - a.end.column;
  });

  const kept: CodeBlockFragment[] = [];
  for (const f of sorted) {
    if (!kept.some((k) => shapeSpansContain(k, f))) kept.push(f);
  }
  return kept;
}

/**
 * Longest common subsequence of two string arrays, returned as the shared
 * sequence itself (so a message can name the shared fields/methods).
 * @param a - The first sequence.
 * @param b - The second sequence.
 * @returns The longest sequence both contain in order.
 */
export function longestCommonSubsequence(a: string[], b: string[]): string[] {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  const seq: string[] = [];
  let i = m;
  let j = n;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      seq.push(a[i - 1]);
      i--;
      j--;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) {
      i--;
    } else {
      j--;
    }
  }
  return seq.reverse();
}

/**
 * Method names from well-known fluent APIs (query/schema builders, validators,
 * commander, promises, DOM/stdlib chains) — "structurally similar by design",
 * so the default-on expression rule stays quiet on them (re-homed verbatim).
 */
const FLUENT_CHAIN_METHODS = new Set([
  // SQL query builders (knex, Kysely, Drizzle, …)
  'select', 'selectDistinct', 'from', 'where', 'andWhere', 'orWhere', 'whereRaw',
  'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull', 'whereExists', 'whereBetween',
  'orderBy', 'groupBy', 'having', 'join', 'innerJoin', 'leftJoin', 'rightJoin',
  'crossJoin', 'fullOuterJoin', 'limit', 'offset', 'distinct', 'count', 'sum', 'avg',
  'first', 'pluck', 'forUpdate', 'forShare', 'skipLocked', 'union', 'unionAll',
  'insert', 'update', 'del', 'delete', 'into', 'returning', 'onConflict', 'ignore',
  'merge', 'increment', 'decrement', 'transacting', 'using', 'updateFrom', 'testSql',
  'toSQL', 'toQuery', 'raw', 'table', 'schemaBuilder', 'queryBuilder', 'partitionBy',
  // Schema builders (knex `table.integer().unsigned().references()`)
  'createTable', 'alterTable', 'dropTable', 'dropTableIfExists', 'renameTable',
  'renameColumn', 'dropColumn', 'integer', 'bigInteger', 'text', 'boolean', 'float',
  'double', 'decimal', 'date', 'dateTime', 'timestamp', 'timestamps', 'time',
  'binary', 'json', 'jsonb', 'uuid', 'unsigned', 'references', 'inTable', 'defaultTo',
  'index', 'unique', 'primary', 'comment', 'foreign', 'onDelete', 'onUpdate',
  'deferrable', 'withKeyName', 'notNullable', 'collate', 'check',
  // Zod / Valibot schema validators
  'trim', 'min', 'max', 'length', 'int', 'positive', 'nonnegative', 'negative',
  'regex', 'email', 'url', 'datetime', 'optional', 'nullish', 'nullable', 'default',
  'describe', 'refine', 'superRefine', 'transform', 'safeParse', 'parse', 'array',
  'object', 'enum', 'record', 'union', 'intersection', 'tuple', 'literal', 'number',
  'string', 'nativeEnum', 'lazy', 'preprocess', 'brand',
  // commander / CLI builders
  'command', 'description', 'option', 'requiredOption', 'action', 'argument',
  'version', 'usage', 'name', 'alias', 'allowUnknownOption', 'exitOverride',
  // Promises
  'then', 'catch', 'finally',
  // DOM / jQuery traversal and JS stdlib array/string method chains
  'closest', 'find', 'text', 'map', 'filter', 'reduce', 'forEach', 'slice', 'split',
  'join', 'replace', 'replaceAll', 'toLowerCase', 'toUpperCase', 'flatMap', 'concat',
]);

/** True when the chain is a fluent library/builder API (not duplicated logic). */
function isFluentChain(names: string[]): boolean {
  return names.some((n) => FLUENT_CHAIN_METHODS.has(n));
}

/** Partition the corpus `code-block` fact by file, dropping excluded files. */
function perFileGroups(
  facts: readonly CodeBlockFact[],
  excluded: ExcludeMatcher,
  includeCrossFile = false,
): Map<string, { blocks: CodeBlockBlock[]; fragments: CodeBlockFragment[] }> {
  const byFile = new Map<string, { blocks: CodeBlockBlock[]; fragments: CodeBlockFragment[] }>();
  for (const fact of facts) {
    // Lua blocks are read by the cross-file Lua arm of `dry/duplicate`, and
    // per file only by a rule that asks (the near-clone rules).
    if (!includeCrossFile && groupsDuplicatesAcrossFiles(fact.file)) continue;
    if (excluded(fact.file)) continue;
    const group = byFile.get(fact.file) ?? { blocks: [], fragments: [] };
    if (fact.kind === 'block') group.blocks.push(fact);
    else group.fragments.push(fact);
    byFile.set(fact.file, group);
  }
  return byFile;
}

/** The fix both duplication rules suggest: replace the copy with a call. */
const EXTRACT_FIX_TEXT = '// Consider extracting to a shared function';

/** The `dry/duplicate` finding for `block`, an exact copy of `original`. */
function exactDuplicateFinding(block: CodeBlockBlock, original: CodeBlockBlock): Finding {
  return {
    ruleId: 'dry/duplicate',
    severity: 'high',
    message: `Duplicate code block detected (${block.lineCount} lines). ` +
      `First occurrence at ${original.file}:${original.start.line}`,
    file: block.file,
    line: block.start.line,
    column: block.start.column,
    symbol: block.hash,
    resolution: {
      action: 'extract-duplicate',
      summary: `Extract the ${block.lineCount}-line block duplicated at ${original.file}:${original.start.line} into a shared function both sites call. If the two copies are meant to change independently (separate programs, one about to diverge), keep them and ${DISMISS}`,
      files: [block.file, original.file],
      lines: [block.start.line, original.start.line],
    },
    fix: { oldText: block.text, newText: EXTRACT_FIX_TEXT },
  };
}

/** The `dry/structural-similarity` finding for `block`, similar to `original`
 *  and to `others` more earlier blocks. */
function structuralFinding(block: CodeBlockBlock, original: CodeBlockBlock, similarity: number, others: number): Finding {
  return {
    ruleId: 'dry/structural-similarity',
    severity: 'high',
    message: `Structurally similar code block detected (${Math.round(similarity * 100)}% similar). ` +
      `First occurrence at ${original.file}:${original.start.line}` +
      (others > 0 ? ` (and ${others} more similar block${others === 1 ? '' : 's'})` : ''),
    file: block.file,
    line: block.start.line,
    column: block.start.column,
    symbol: block.hash,
    resolution: {
      action: 'extract-duplicate',
      summary:
        `This ${block.lineCount}-line block repeats the steps of the one at ${original.file}:${original.start.line} ` +
        'with different names or values. Move the shared steps into one function, pass what differs ' +
        '(a table, a column list, a type, a callback) as parameters, and call it from both places. ' +
        'If the two are meant to change independently, keep them and dismiss this finding with that reason ' +
        '(`code-audit dismiss <fingerprint> --reason "…"`).',
      files: [block.file, original.file],
      lines: [block.start.line, original.start.line],
    },
    fix: { oldText: block.text, newText: EXTRACT_FIX_TEXT },
  };
}

/** Re-homes `reportExactDuplicates` (per file): group by hash, flag repeats. */
function detectExactDuplicates(blocks: CodeBlockBlock[], cfg: DryBlockConfig): Finding[] {
  const minLine = cfg.minLineThreshold || 5;
  const large = blocks.filter((b) => b.lineCount >= minLine);
  const deduped = deduplicateBlocks(large);

  const byHash = new Map<string, CodeBlockBlock[]>();
  for (const block of deduped) {
    const group = byHash.get(block.hash) ?? [];
    group.push(block);
    byHash.set(block.hash, group);
  }

  const findings: Finding[] = [];
  for (const group of byHash.values()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort(byFileAndLine);
    const original = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const block = sorted[i];
      if (spansOverlap(original, block)) continue;
      findings.push(exactDuplicateFinding(block, original));
    }
  }
  return findings;
}

/**
 * A block's lines of code for the structural floor: lines holding anything
 * outside a backtick literal's text. A template's `${…}` interpolations are
 * code; its literal text is not. A method that only returns a 20-line template
 * holds a few lines of code, and two such methods share a skeleton
 * (`return LIT`) whatever their text — while two templates built from the same
 * interpolated calls still count every line those calls span.
 * `dry/duplicate` keeps raw lines: the same 20-line text pasted twice is a copy.
 * @param block - The block.
 * @returns Its lines with code outside template text.
 */
function codeLineCount(block: CodeBlockBlock): number {
  const text = block.text;
  const codeLines = new Set<number>();
  // Each entry is an open template; its number is the brace depth of the
  // interpolation in progress (-1 while in the template's own text).
  const templates: number[] = [];
  let line = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\n') { line++; continue; }
    const top = templates.length > 0 ? templates[templates.length - 1] : null;
    if (top === -1) {
      // Template text: only an escape, the closing backtick or `${` matters.
      if (c === '\\') { if (text[i + 1] !== '\n') i++; continue; }
      if (c === '`') { templates.pop(); codeLines.add(line); continue; }
      if (c === '$' && text[i + 1] === '{') { templates[templates.length - 1] = 0; codeLines.add(line); i++; }
      continue;
    }
    if (quote) {
      if (c === '\\') { if (text[i + 1] !== '\n') i++; continue; }
      if (c === quote) quote = null;
      codeLines.add(line);
      continue;
    }
    if (c.trim() === '') continue;
    codeLines.add(line);
    if (c === '/' && text[i + 1] === '/') {
      // A line comment: code for counting, but its quotes and backticks are text.
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      const end = close === -1 ? text.length : close + 2;
      for (let j = i; j < end; j++) {
        if (text[j] === '\n') { line++; codeLines.add(line); }
      }
      i = end - 1;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '`') { templates.push(-1); continue; }
    if (top !== null) {
      if (c === '{') templates[templates.length - 1] = top + 1;
      else if (c === '}') templates[templates.length - 1] = top === 0 ? -1 : top - 1;
    }
  }
  return codeLines.size;
}

/** Re-homes `reportStructuralDuplicates` (per file): Jaccard over token-kind skeletons. */
function detectStructuralDuplicates(blocks: CodeBlockBlock[], cfg: DryBlockConfig): Finding[] {
  const minLine = cfg.minLineThreshold || 5;
  const threshold = cfg.similarityThreshold ?? 0.85;
  const large = blocks.filter((b) => b.lineCount >= minLine && codeLineCount(b) >= minLine);
  const deduped = deduplicateBlocks(large);

  // One finding per copy beyond the first: a block similar to several earlier
  // blocks is one duplication, reported once against the earliest of them, not
  // once per pair (N copies used to emit N(N-1)/2 findings).
  const findings: Finding[] = [];
  for (let j = 1; j < deduped.length; j++) {
    const block = deduped[j];
    const earlier: { original: CodeBlockBlock; similarity: number }[] = [];
    for (let i = 0; i < j; i++) {
      const original = deduped[i];
      if (original.hash === block.hash) continue;
      if (spansOverlap(original, block)) continue;
      const similarity = computeJaccardSimilarity(original.structuralSkeleton, block.structuralSkeleton);
      if (similarity >= threshold) earlier.push({ original, similarity });
    }
    if (earlier.length === 0) continue;
    const { original } = earlier[0];
    const similarity = Math.max(...earlier.map((e) => e.similarity));
    const others = earlier.length - 1;
    findings.push(structuralFinding(block, original, similarity, others));
  }
  return findings;
}

// ── Cross-file arms ─────────────────────────────────────────────────────────
//
// The per-file passes above stay as they are; these add only what they cannot
// see: a copy whose earliest match is in another file. A block the per-file pass
// already reported is not reported again, so every existing finding (and its
// fingerprint) is unchanged.

/** The blocks the per-file pass of a rule compares, across every file. */
function comparableBlocks(
  facts: readonly CodeBlockFact[],
  excluded: ExcludeMatcher,
  cfg: DryBlockConfig,
  includeCrossFile: boolean,
  lines: (block: CodeBlockBlock) => number = (b) => b.lineCount,
): CodeBlockBlock[] {
  const minLine = cfg.minLineThreshold || 5;
  const out: CodeBlockBlock[] = [];
  for (const { blocks } of perFileGroups(facts, excluded, includeCrossFile).values()) {
    out.push(...deduplicateBlocks(blocks.filter((b) => b.lineCount >= minLine && lines(b) >= minLine)));
  }
  return out.sort(byFileAndLine);
}

/** `${file}:${line}` of every block a per-file pass reported. */
function reportedAt(findings: readonly Finding[]): Set<string> {
  return new Set(findings.map((f) => `${f.file}:${f.line}`));
}

/**
 * `dry/duplicate` across files: for an exact copy in several files, each file's
 * first copy (after the first file) is reported against the earliest occurrence.
 * Later copies in the same file are the per-file pass's.
 */
function detectCrossFileExactDuplicates(blocks: readonly CodeBlockBlock[], already: Set<string>): Finding[] {
  const byHash = new Map<string, CodeBlockBlock[]>();
  for (const block of blocks) {
    const group = byHash.get(block.hash) ?? [];
    group.push(block);
    byHash.set(block.hash, group);
  }
  const findings: Finding[] = [];
  for (const group of byHash.values()) {
    const original = group[0];
    const seenFiles = new Set([original.file]);
    for (const block of group) {
      if (seenFiles.has(block.file)) continue;
      seenFiles.add(block.file);
      if (already.has(`${block.file}:${block.start.line}`)) continue;
      findings.push(exactDuplicateFinding(block, original));
    }
  }
  return findings;
}

/** A block's skeleton bigram set, computed once for the cross-file pass. */
function skeletonGrams(block: CodeBlockBlock): Set<string> {
  return countedBigrams(block.structuralSkeleton);
}

/**
 * Each block's skeleton bigrams as integer ranks, rarest first (ranked by how
 * many blocks hold them), the order prefix filtering needs: two sets with
 * Jaccard ≥ t share a gram within each one's first `n − ⌈t·n⌉ + 1` grams.
 */
function rarestFirstGrams(blocks: readonly CodeBlockBlock[]): Int32Array[] {
  const sets = blocks.map(skeletonGrams);
  const frequency = new Map<string, number>();
  for (const set of sets) for (const g of set) frequency.set(g, (frequency.get(g) ?? 0) + 1);
  const rank = new Map<string, number>();
  [...frequency.keys()]
    .sort((x, y) => (frequency.get(x)! - frequency.get(y)!) || (x < y ? -1 : x > y ? 1 : 0))
    .forEach((g, r) => rank.set(g, r));
  return sets.map((set) => Int32Array.from(set, (g) => rank.get(g)!).sort());
}

/** Jaccard similarity of two ascending, duplicate-free rank arrays. */
function jaccardOfSorted(a: Int32Array, b: Int32Array): number {
  let i = 0;
  let k = 0;
  let intersection = 0;
  while (i < a.length && k < b.length) {
    if (a[i] === b[k]) { intersection++; i++; k++; } else if (a[i] < b[k]) i++; else k++;
  }
  const union = a.length + b.length - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** The prefix length that guarantees two sets at Jaccard ≥ t share a prefix gram. */
function prefixLength(size: number, threshold: number): number {
  return size - Math.ceil(threshold * size - 1e-9) + 1;
}

/**
 * `dry/structural-similarity` across files: a block the per-file pass did not
 * report, structurally similar to a block in an earlier file, is reported once
 * against the earliest such block. A block with an exact copy in an earlier
 * file, and exact copies generally, are `dry/duplicate`'s. Candidates come from
 * an index of each earlier block's rarest grams (prefix filtering), which finds
 * every pair at or above the threshold without comparing every pair.
 */
function detectCrossFileStructuralDuplicates(
  blocks: readonly CodeBlockBlock[],
  cfg: DryBlockConfig,
  already: Set<string>,
): Finding[] {
  const threshold = cfg.similarityThreshold ?? 0.85;
  const grams = rarestFirstGrams(blocks);
  // A block with an exact copy in an earlier file is `dry/duplicate`'s.
  const firstFileOfHash = new Map<string, string>();
  for (const b of blocks) if (!firstFileOfHash.has(b.hash)) firstFileOfHash.set(b.hash, b.file);

  const index = new Map<number, number[]>();
  const findings: Finding[] = [];
  for (let j = 0; j < blocks.length; j++) {
    const block = blocks[j];
    const prefix = grams[j].subarray(0, prefixLength(grams[j].length, threshold));
    const reportable = grams[j].length > 0
      && !already.has(`${block.file}:${block.start.line}`)
      && firstFileOfHash.get(block.hash) === block.file;
    if (reportable) {
      const candidates = new Set<number>();
      for (const g of prefix) for (const i of index.get(g) ?? []) candidates.add(i);
      // The earliest similar block is the original; the message shows the highest similarity.
      let earliest = -1;
      let highest = 0;
      let matches = 0;
      for (const i of candidates) {
        const original = blocks[i];
        if (original.file === block.file || original.hash === block.hash) continue;
        const similarity = jaccardOfSorted(grams[i], grams[j]);
        if (similarity < threshold) continue;
        matches++;
        if (earliest < 0 || i < earliest) earliest = i;
        highest = Math.max(highest, similarity);
      }
      if (earliest >= 0) {
        const original = blocks[earliest];
        const others = matches - 1;
        findings.push(structuralFinding(block, original, highest, others));
      }
    }
    for (const g of prefix) {
      const list = index.get(g);
      if (list) list.push(j);
      else index.set(g, [j]);
    }
  }
  return findings;
}

/** Build the `dry/similar-expression` finding for `fragment` resembling `first`. */
function buildSimilarityViolation(
  fragment: CodeBlockFragment,
  first: CodeBlockFragment,
  shared: string[],
): Finding {
  const isObject = fragment.fragmentKind === 'object';
  const label = isObject ? 'object literal' : 'call chain';
  const unit = isObject ? 'fields' : 'methods';
  const targetClause = isObject && fragment.target
    ? ` built for "${fragment.target}"`
    : '';
  return {
    ruleId: 'dry/similar-expression',
    severity: 'high',
    message: `Near-identical ${label}${targetClause} detected (${shared.length} shared ${unit}: ${shared.join(', ')}). ` +
      `First occurrence at ${first.file}:${first.start.line}`,
    file: fragment.file,
    line: fragment.start.line,
    column: fragment.start.column,
    symbol: shared.join('.'),
    resolution: {
      action: 'extract-shared-expression',
      summary: `Extract the shared ${isObject ? 'field list' : 'method chain'} (${shared.join(', ')}) into a shared helper, builder, or constant both sites use. If the sites only look alike and mean different things, keep them and ${DISMISS}`,
      files: [fragment.file, first.file],
      lines: [fragment.start.line, first.start.line],
    },
    fix: { oldText: fragment.text, newText: `// Consider extracting the shared ${unit} into a shared helper` },
  };
}

/** Both literals set `name` to a plain literal, and not the same one (`id: 1` / `id: 2`):
 *  the field is shared by shape only. */
function differentLiterals(a: CodeBlockFragment, b: CodeBlockFragment, name: string): boolean {
  const x = a.literalValues?.[name];
  const y = b.literalValues?.[name];
  return x !== undefined && y !== undefined && x !== y;
}

/** Re-homes `reportExpressionSimilarities` (per file): LCS over fragment names. */
function detectExpressionSimilarities(fragments: CodeBlockFragment[], cfg: DryBlockConfig): Finding[] {
  const min = cfg.minShapeNames || 4;
  // The legacy walk filtered fragments during collection: object literals were
  // dropped only for having too few names, while call chains were also dropped
  // when they were fluent library/builder APIs. Re-apply that same split here —
  // a fluent-chain exclusion on an object literal would wrongly drop a
  // `{ select, from, where, orderBy }` literal that the legacy code compared.
  const eligible = fragments.filter((f) => {
    if (f.names.length < min) return false;
    if (f.fragmentKind === 'chain' && (f.rootsAtLibrary || isFluentChain(f.names))) return false;
    return true;
  });
  const deduped = dedupeShapeFragments(eligible);

  const reported = new Set<number>();
  const findings: Finding[] = [];
  for (let j = 1; j < deduped.length; j++) {
    if (reported.has(j)) continue;
    for (let i = 0; i < j; i++) {
      if (deduped[i].fragmentKind !== deduped[j].fragmentKind) continue;
      if (deduped[i].target !== deduped[j].target) continue;
      if (deduped[i].literalType !== deduped[j].literalType) continue;
      const shared = longestCommonSubsequence(deduped[i].names, deduped[j].names)
        .filter((name) => !differentLiterals(deduped[i], deduped[j], name));
      if (shared.length < min) continue;
      findings.push(buildSimilarityViolation(deduped[j], deduped[i], shared));
      reported.add(j);
      break;
    }
  }
  return findings;
}

// ── Lua arms (cross-file) ─────────────────────────────────────────────────────

/**
 * The fewest tokens a Lua function body (or control-flow statement) must hold
 * for an exact copy of it to be reported. Lua functions are short — a predicate
 * written twice is one line — so the TS 15-line floor would never see the copy
 * the rule exists to find; a token floor separates a copied rule
 * (`return issecret ~= nil and issecret(v) == true`, 11 tokens) from the short
 * common expressions every file repeats (`return nil`, `if not frame then
 * return end`, `self.db = db`).
 */
const CROSS_FILE_MIN_BLOCK_TOKENS = 10;

/** True when a Lua file is outside the Lua arms: a path the dry
 *  `excludePatterns` exclude. (Busted `*_spec.lua` files are excluded by the
 *  default `excludePaths`, not here.) */
function isCrossFileSkipped(file: string, excluded: ExcludeMatcher): boolean {
  return excluded(file);
}

/** `file:line` for a message. */
function at(loc: { file: string; line: number }): string {
  return `${loc.file}:${loc.line}`;
}

/** Earliest file, then line, then column first. */
function byLocation(a: { file: string; line: number; column: number }, b: { file: string; line: number; column: number }): number {
  if (a.file !== b.file) return a.file.localeCompare(b.file);
  return a.line - b.line || a.column - b.column;
}

/**
 * The cross-file arm of `duplicate-string-literal` (languages whose policy groups
 * duplicates across files; Lua today): group every non-test such literal by
 * its content (delimiters stripped, so `"x"` and `'x'` are one literal) ACROSS
 * files, and report a literal that appears in two or more files, or more than
 * twice in one file (the TS per-file bar). The same value filters as TS apply:
 * longer than 10 characters, and not a name (`isNameText`). One finding per
 * literal, anchored at its first occurrence, naming every occurrence.
 */
function detectPolicyCrossFileStringLiteral(facts: readonly StringLiteralFact[], excluded: ExcludeMatcher): Finding[] {
  const groups = new Map<string, StringLiteralFact[]>();
  for (const lit of facts) {
    if (!groupsDuplicatesAcrossFiles(lit.file) || isCrossFileSkipped(lit.file, excluded)) continue;
    if (lit.value.length <= 10) continue;
    const content = lit.content ?? lit.value;
    if (isNameText(content)) continue;
    const group = groups.get(content) ?? [];
    group.push(lit);
    groups.set(content, group);
  }

  const findings: Finding[] = [];
  for (const group of groups.values()) {
    const files = new Set(group.map((l) => l.file));
    if (group.length <= 2 && files.size < 2) continue;
    const sorted = [...group].sort(byLocation);
    const first = sorted[0];
    const where = sorted.map(at).join(', ');
    findings.push({
      ruleId: 'duplicate-string-literal',
      severity: 'high',
      message: `String literal ${first.value.substring(0, 60)} is duplicated ${sorted.length} times across ${files.size} file(s): ${where}`,
      file: first.file,
      line: first.line,
      column: first.column,
      symbol: first.value.substring(0, 50),
      resolution: {
        action: 'extract-constant',
        summary: `Define ${first.value.substring(0, 60)} once (a shared constant on the addon namespace) and read it at ${where}. If the values only happen to be equal and would change separately, keep them and ${DISMISS}`,
        files: sorted.map((l) => l.file),
        lines: sorted.map((l) => l.line),
      },
      fix: { oldText: first.value, newText: '-- Consider extracting to a shared constant' },
    });
  }
  return findings;
}

/** True when `inner`'s span lies inside `outer`'s (same file). */
function blockContains(outer: CodeBlockBlock, inner: CodeBlockBlock): boolean {
  if (outer.file !== inner.file) return false;
  const startsAfter = outer.start.line < inner.start.line
    || (outer.start.line === inner.start.line && outer.start.column <= inner.start.column);
  const endsBefore = outer.end.line > inner.end.line
    || (outer.end.line === inner.end.line && outer.end.column >= inner.end.column);
  return startsAfter && endsBefore;
}

/** A Lua block's label for a message: its qualified name, else its node type. */
function crossFileBlockLabel(b: CodeBlockBlock): string {
  return b.name ?? b.nodeType.replace(/_/g, ' ');
}

/**
 * The cross-file arm of `dry/duplicate` (languages whose policy groups duplicates
 * across files; Lua today): group every non-test such block of at least
 * {@link CROSS_FILE_MIN_BLOCK_TOKENS} body tokens by its hash (a function's parameters +
 * body tokens, so the copy under another name or with other comments matches)
 * ACROSS files. Like the TS arm, each later copy is reported against the first
 * occurrence, and the finding names both locations. A copy nested inside an
 * already-reported copy (the `if` inside a duplicated loop) is not reported
 * again — the larger copy is the one to extract.
 */
function detectPolicyCrossFileDuplicates(facts: readonly CodeBlockFact[], excluded: ExcludeMatcher): Finding[] {
  const groups = new Map<string, CodeBlockBlock[]>();
  for (const fact of facts) {
    if (fact.kind !== 'block' || !groupsDuplicatesAcrossFiles(fact.file) || isCrossFileSkipped(fact.file, excluded)) continue;
    if ((fact.tokenCount ?? 0) < CROSS_FILE_MIN_BLOCK_TOKENS) continue;
    const group = groups.get(fact.hash) ?? [];
    group.push(fact);
    groups.set(fact.hash, group);
  }

  // Largest copies first, so a nested copy finds its container already reported.
  const ordered = [...groups.values()]
    .filter((g) => g.length >= 2)
    .sort((a, b) => (b[0].tokenCount ?? 0) - (a[0].tokenCount ?? 0) || byFileAndLine(a[0], b[0]));
  const reported: CodeBlockBlock[] = [];
  const findings: Finding[] = [];
  for (const group of ordered) {
    const live = group
      .filter((b) => !reported.some((r) => blockContains(r, b)))
      .sort(byFileAndLine);
    if (live.length < 2) continue;
    const original = live[0];
    reported.push(...live);
    for (const block of live.slice(1)) {
      findings.push({
        ruleId: 'dry/duplicate',
        severity: 'high',
        message: `Duplicate code block detected (${crossFileBlockLabel(block)}, ${block.tokenCount} tokens) at ${at({ file: block.file, line: block.start.line })}. ` +
          `First occurrence at ${at({ file: original.file, line: original.start.line })} (${crossFileBlockLabel(original)})`,
        file: block.file,
        line: block.start.line,
        column: block.start.column,
        symbol: block.hash,
        resolution: {
          action: 'extract-duplicate',
          summary: `Keep one ${crossFileBlockLabel(original)} (${at({ file: original.file, line: original.start.line })}) and call it from ${at({ file: block.file, line: block.start.line })} instead of the copy. If the copy is meant to change independently, keep it and ${DISMISS}`,
          files: [block.file, original.file],
          lines: [block.start.line, original.start.line],
        },
        fix: { oldText: block.text, newText: '-- Consider calling the shared function' },
      });
    }
  }
  return findings;
}

// ── dry-pair seeding (Spec 70 2b: the diverging-clone write, moved here) ──────

/** One duplicate/structure pair seeded into `dry_pair_history`, re-homing the
 *  legacy `UniversalDRYAnalyzer.seedPair` output. `rule` is the legacy tag
 *  (`dry/duplicate` | `dry/structural-similarity`) and is not written to the
 *  table — the writer reads only the ten anchor/hash/similarity fields. */
export interface DryPairSeed {
  pairFingerprint: string;
  file1: string;
  symbol1: string;
  line1: number;
  contentHash1: string;
  file2: string;
  symbol2: string;
  line2: number;
  contentHash2: string;
  similarity: number;
  rule: string;
}

/**
 * The legacy `computeJaccardSimilarity` (UniversalDRYAnalyzer.ts) — a bare
 * token-SET Jaccard over the whitespace-split skeleton. The migrated
 * `dry/structural-similarity` rule deliberately uses a *bigram* Jaccard
 * (`computeJaccardSimilarity` above), but the seed write must reproduce the
 * *legacy* `dry_pair_history` series byte-for-byte, so it re-homes the legacy
 * bare-token-set metric rather than the migrated bigram.
 */
function computeBareTokenJaccard(text1: string, text2: string): number {
  const tokens1 = new Set(text1.split(/\s+/).filter(Boolean));
  const tokens2 = new Set(text2.split(/\s+/).filter(Boolean));

  let intersection = 0;
  for (const t of tokens1) {
    if (tokens2.has(t)) intersection++;
  }

  const union = tokens1.size + tokens2.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/** The legacy order-independent pair identity: SHA256 of the sorted
 *  `file|nodeType|line` ids. */
function computePairFingerprint(original: CodeBlockBlock, block: CodeBlockBlock): string {
  const id1 = `${original.file}|${original.nodeType}|${original.start.line}`;
  const id2 = `${block.file}|${block.nodeType}|${block.start.line}`;
  const sorted = [id1, id2].sort();
  return crypto.createHash('sha256').update(sorted.join('||')).digest('hex');
}

/**
 * Seed the `dry_pair_history` rows the legacy `createDryVisitor` accumulated,
 * from the phase `code-block` fact. This re-homes the pair half of the legacy
 * `analyzeAST` — per-file filter → dedupe → compare — over the projected data:
 *
 *   - exact-duplicate pairs (`dry/duplicate`, similarity 1.0) always seed;
 *   - structural pairs (`dry/structural-similarity`) also always seed, with the
 *     legacy bare-token-set Jaccard (not the migrated rule's bigram) and the
 *     legacy `similarityThreshold`.
 *
 * There is no structural select-gate to re-home here. §10 made config *tune*
 * similarity, never *select* which pairs the divergence tracker sees, and the
 * migrated `dry/structural-similarity` rule already runs unconditionally — so
 * the write must too. A pair that is only ever
 * structurally similar (never an exact duplicate) still has to produce a
 * similarity series, or `dry/diverging-clone` can never observe a decline:
 * exact-duplicate pairs are pinned at 1.0 and either stay 1.0 or drop out of
 * the seed entirely once they stop being exact, so the structural arm is the
 * only source of the sub-1.0 rows a decline is made of.
 *
 * The three block *rules* re-apply `minLineThreshold`/`similarityThreshold` in
 * `detectExactDuplicates`/`detectStructuralDuplicates`; the seed repeats the
 * same per-file filter/dedupe so the written `(fingerprint, contentHash, line)`
 * tuple is byte-identical to what the legacy visitor accumulated (with its
 * gate on).
 *
 * @param codeBlocks - The assembled `code-block` corpus fact.
 * @param config - The default-merged dry config (the rule's `resolveBlockConfig`).
 * @param projectRoot - The project root `excludePatterns` are matched relative to.
 * @returns The seeded pairs, in per-file walk order.
 */
export function seedDryPairs(codeBlocks: readonly CodeBlockFact[], config: DryBlockConfig, projectRoot?: string): DryPairSeed[] {
  const minLine = config.minLineThreshold || 5;
  const threshold = config.similarityThreshold ?? 0.85;
  const pairs: DryPairSeed[] = [];

  const seed = (original: CodeBlockBlock, block: CodeBlockBlock, similarity: number, rule: string): void => {
    pairs.push({
      pairFingerprint: computePairFingerprint(original, block),
      file1: original.file,
      symbol1: `${original.nodeType}:${original.start.line}`,
      line1: original.start.line,
      contentHash1: original.hash,
      file2: block.file,
      symbol2: `${block.nodeType}:${block.start.line}`,
      line2: block.start.line,
      contentHash2: block.hash,
      similarity,
      rule,
    });
  };

  // Lua is seeded per file like every language: its blocks carry skeletons,
  // and the near-clone rules read its pairs per file.
  for (const { blocks } of perFileGroups(codeBlocks, excludeMatcher(config, projectRoot), true).values()) {
    const large = blocks.filter((b) => b.lineCount >= minLine);
    const deduped = deduplicateBlocks(large);

    // Exact duplicates — group by hash, seed each later block against the earliest.
    const byHash = new Map<string, CodeBlockBlock[]>();
    for (const block of deduped) {
      const group = byHash.get(block.hash) ?? [];
      group.push(block);
      byHash.set(block.hash, group);
    }
    for (const group of byHash.values()) {
      if (group.length < 2) continue;
      const sorted = [...group].sort(byFileAndLine);
      const original = sorted[0];
      for (let i = 1; i < sorted.length; i++) {
        const block = sorted[i];
        if (spansOverlap(original, block)) continue;
        seed(original, block, 1.0, 'dry/duplicate');
      }
    }

    // Structural similarity — bare-token-set Jaccard, seeded unconditionally
    // (there is no select-gate; the migrated rule runs unconditionally, and the
    // divergence tracker needs this arm's sub-1.0 rows to ever observe a decline).
    for (let i = 0; i < deduped.length; i++) {
      const original = deduped[i];
      for (let j = i + 1; j < deduped.length; j++) {
        const block = deduped[j];
        if (original.hash === block.hash) continue;
        if (spansOverlap(original, block)) continue;
        const similarity = computeBareTokenJaccard(original.structuralSkeleton, block.structuralSkeleton);
        if (similarity < threshold) continue;
        seed(original, block, similarity, 'dry/structural-similarity');
      }
    }
  }

  return pairs;
}

// ── diverging-clone (cross-run pair tracking, Spec 13 R5) ─────────────────────

/** Config surface the diverging-clone rule reads (subset of `DivergenceConfig`). */
interface DivergenceCfg {
  divergenceThreshold?: number;
  divergenceRuns?: number;
}

/** The fallback the legacy auditRunner Phase 2 hardcoded when no divergence
 *  config was set (mirrors `DEFAULT_ANALYZER_CONFIGS.dry.divergence`). */
const DIVERGENCE_DEFAULTS: DivergenceCfg = {
  divergenceThreshold: 0.05,
  divergenceRuns: 2,
};

/** Re-homes auditRunner Phase 2 verbatim: flag a pair whose similarity fell by
 *  `divergenceThreshold` for `divergenceRuns` consecutive runs. The
 *  `clone-pair-history` fact is grouped by fingerprint with its series already
 *  in timestamp order, so the anchor (file/line) is the group's most recent row. */
function detectDivergingClone(facts: ClonePairHistoryFact, cfg: DivergenceCfg): Finding[] {
  const threshold = cfg.divergenceThreshold ?? 0.05;
  const requiredDeclines = cfg.divergenceRuns ?? 2;
  if (threshold <= 0) return [];

  const findings: Finding[] = [];
  for (const group of facts) {
    const rows = group.rows;
    if (rows.length < requiredDeclines + 1) continue;

    // Check the last `requiredDeclines` consecutive pairs for a decline.
    let consecutiveDeclines = 0;
    for (let i = rows.length - requiredDeclines; i < rows.length; i++) {
      if (rows[i].similarity < rows[i - 1].similarity - threshold) {
        consecutiveDeclines++;
      }
    }

    if (consecutiveDeclines >= requiredDeclines) {
      const currentSim = rows[rows.length - 1].similarity;
      const prevSim = rows[rows.length - 2].similarity;
      const drop = Math.round((prevSim - currentSim) * 1000) / 1000;
      const fp = group.fingerprint;
      findings.push({
        ruleId: 'dry/diverging-clone',
        severity: 'severe',
        message: `Clone pair has diverged: similarity dropped ${drop} (from ${prevSim.toFixed(3)} to ${currentSim.toFixed(3)}) across ${requiredDeclines} consecutive runs (pair: ${fp.slice(0, 12)}…). Review ${group.file1}:${group.line1} and ${group.file2}:${group.line2} for diverged logic.`,
        suggestion:
          `Compare the two copies and decide which change was meant for both: a bug fixed in one and not the other means applying the fix to the second copy, and the lasting fix is to merge them into one shared function both call. ` +
          `If they are meant to differ now, keep both and ${DISMISS}`,
        file: group.file1,
        line: group.line1,
        // §7 — the pair fingerprint is the stable identity that located this finding.
        symbol: fp,
      });
    }
  }
  return findings;
}

// ── The rules ─────────────────────────────────────────────────────────────────

const duplicateImport: RuleDefinition<DryNeeds> = {
  id: 'duplicate-import',
  analyzer: 'dry',
  needs: DRY_NEEDS,
  severity: 'high',
  message: META.message,
  docs: META.docs,
  thresholds: META.thresholds,
  samples: META.samples,
  analyze(ctx): Finding[] {
    return detectDuplicateImport(ctx.facts['imports']);
  },
};

const duplicateStringLiteral: RuleDefinition<StringLiteralNeeds> = {
  id: 'duplicate-string-literal',
  analyzer: 'dry',
  needs: STRING_LITERAL_NEEDS,
  severity: 'high',
  message: STRING_META.message,
  docs: STRING_META.docs,
  thresholds: STRING_META.thresholds,
  samples: STRING_META.samples,
  analyze(ctx): Finding[] {
    const literals = ctx.facts['string-literals'];
    const excluded = excludeMatcher(resolveBlockConfig(ctx.thresholds), ctx.projectRoot);
    return [...detectDuplicateStringLiteral(literals), ...detectPolicyCrossFileStringLiteral(literals, excluded)];
  },
};

const dryDuplicate: RuleDefinition<DuplicateBlockNeeds> = {
  id: 'dry/duplicate',
  analyzer: 'dry',
  needs: DUPLICATE_BLOCK_NEEDS,
  severity: 'high',
  message: DUP_META.message,
  docs: DUP_META.docs,
  thresholds: DUP_META.thresholds,
  samples: DUP_META.samples,
  analyze(ctx): Finding[] {
    const cfg = resolveBlockConfig(ctx.thresholds);
    const findings: Finding[] = [];
    const excluded = excludeMatcher(cfg, ctx.projectRoot);
    for (const { blocks } of perFileGroups(ctx.facts['code-block'], excluded).values()) {
      findings.push(...detectExactDuplicates(blocks, cfg));
    }
    const across = comparableBlocks(ctx.facts['code-block'], excluded, cfg, false);
    findings.push(...detectCrossFileExactDuplicates(across, reportedAt(findings)));
    findings.push(...detectPolicyCrossFileDuplicates(ctx.facts['code-block'], excludeMatcher(cfg, ctx.projectRoot)));
    return findings;
  },
};

const dryStructuralSimilarity: RuleDefinition<CodeBlockNeeds> = {
  id: 'dry/structural-similarity',
  analyzer: 'dry',
  needs: CODE_BLOCK_NEEDS,
  severity: 'high',
  message: STRUCT_META.message,
  docs: STRUCT_META.docs,
  thresholds: STRUCT_META.thresholds,
  samples: STRUCT_META.samples,
  analyze(ctx): Finding[] {
    const cfg = resolveBlockConfig(ctx.thresholds);
    const findings: Finding[] = [];
    const excluded = excludeMatcher(cfg, ctx.projectRoot);
    for (const { blocks } of perFileGroups(ctx.facts['code-block'], excluded, true).values()) {
      findings.push(...detectStructuralDuplicates(blocks, cfg));
    }
    const across = comparableBlocks(ctx.facts['code-block'], excluded, cfg, true, codeLineCount);
    findings.push(...detectCrossFileStructuralDuplicates(across, cfg, reportedAt(findings)));
    return findings;
  },
};

const drySimilarExpression: RuleDefinition<CodeBlockNeeds> = {
  id: 'dry/similar-expression',
  analyzer: 'dry',
  needs: CODE_BLOCK_NEEDS,
  severity: 'high',
  message: EXPR_META.message,
  docs: EXPR_META.docs,
  thresholds: EXPR_META.thresholds,
  samples: EXPR_META.samples,
  analyze(ctx): Finding[] {
    const cfg = resolveBlockConfig(ctx.thresholds);
    const findings: Finding[] = [];
    for (const { fragments } of perFileGroups(ctx.facts['code-block'], excludeMatcher(cfg, ctx.projectRoot), true).values()) {
      findings.push(...detectExpressionSimilarities(fragments, cfg));
    }
    return findings;
  },
};

const divergingClone: RuleDefinition<ClonePairNeeds> = {
  id: 'dry/diverging-clone',
  analyzer: 'dry',
  needs: CLONE_PAIR_NEEDS,
  severity: 'severe',
  message: DIVERGING_META.message,
  docs: DIVERGING_META.docs,
  thresholds: DIVERGING_META.thresholds,
  samples: DIVERGING_META.samples,
  analyze(ctx): Finding[] {
    // The divergence knobs resolve the same way the legacy Phase 2 did: the
    // dry namespace's `divergence` object, or the hardcoded fallback. The
    // top-level `divergence` config is threaded into `dry.divergence` by the
    // caller (§11.1), so `ctx.thresholds['divergence']` is the effective value.
    const divergence = (ctx.thresholds['divergence'] as DivergenceCfg | undefined) ?? DIVERGENCE_DEFAULTS;
    return detectDivergingClone(ctx.facts['clone-pair-history'], divergence);
  },
};

/** The DRY rules, in registry order. The element type is the union of each
 *  rule's `RuleDefinition<N>` (as for `solidRules`): two of them declare `lua`
 *  and the rest do not, so no single `N` covers them. */
export const dryRules = [
  duplicateImport,
  duplicateStringLiteral,
  dryDuplicate,
  dryStructuralSimilarity,
  drySimilarExpression,
  divergingClone,
];
