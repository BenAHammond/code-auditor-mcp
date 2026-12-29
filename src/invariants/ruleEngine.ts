/**
 * Invariant Rules Engine — checks files and call graph against user-defined rules.
 *
 * Rule kinds:
 *   import-ban       — no file may import a banned module (except exempt files)
 *   call-constraint   — restrict which files may call a given function
 *   module-boundary   — files in `from` may not import from `to`
 *   naming            — exported symbols must match a regex
 *   ast-pattern       — AST node pattern matching via @ast-grep/napi
 *   style-mechanism   — enforce allowed style mechanisms per file
 *   no-raw-values     — enforce design-token references for specified CSS properties
 */

import picomatch from 'picomatch';
import path from 'path';
import sg from '@ast-grep/napi';
import type { IndexHandle } from '../types.js';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';
import type {
  InvariantRule,
  ImportBanRule,
  CallConstraintRule,
  ModuleBoundaryRule,
  NamingRule,
  AstPatternRule,
  StyleMechanismRule,
  NoRawValuesRule,
  RuleViolation,
  RuleCheckResult,
} from './types.js';

/**
 * A finding's message. A rule's configured `message` is the project's remedy,
 * so it leads; the detail (which module, property and value, symbol) follows,
 * because without it the reader can't tell what on the line to change.
 *
 * @param rule - The rule that fired; `message` is optional.
 * @param detail - What this finding located.
 * @returns The configured message with the detail in parentheses, or the detail alone.
 */
function findingMessage(rule: { message?: string }, detail: string): string {
  return rule.message ? `${rule.message} (${detail})` : detail;
}

export type { InvariantRule, RuleViolation, RuleCheckResult } from './types.js';
export { hasRules } from './ruleValidator.js';

// ── Globbing helpers ──────────────────────────────────────────────────────

/** Chunked IN-clause bound (SQLite max host params, conservative). */
const SQLITE_MAX_VARIABLES = 900;

/**
 * Build a `col IN (...)` predicate over `values` as a single SQL fragment that
 * respects the SQLite bind-parameter cap: the values are chunked into groups of
 * `SQLITE_MAX_VARIABLES` and joined with `OR`, so the caller passes `values` as
 * the single `?` list and issues one query — no per-item query loop.
 */
function chunkedInClause(col: string, values: readonly string[]): string {
  const chunks: string[][] = [];
  for (let i = 0; i < values.length; i += SQLITE_MAX_VARIABLES) {
    chunks.push(values.slice(i, i + SQLITE_MAX_VARIABLES) as string[]);
  }
  return chunks
    .map((c) => `${col} IN (${c.map(() => '?').join(', ')})`)
    .join(' OR ');
}

/** Cache compiled matchers keyed by pattern */
const matcherCache = new Map<string, ReturnType<typeof picomatch>>();

function matchesPattern(pattern: string, path: string): boolean {
  let m = matcherCache.get(pattern);
  if (!m) {
    m = picomatch(pattern, { dot: true });
    matcherCache.set(pattern, m);
  }
  return m(path);
}

function matchesAny(patterns: string[], path: string): boolean {
  return patterns.some(p => matchesPattern(p, path));
}

function matchesNone(patterns: string[], path: string): boolean {
  return !matchesAny(patterns, path);
}

// ── File-level import extraction ──────────────────────────────────────────

/**
 * One import statement, dynamic `import()` or `require()` found in a file,
 * with its specifier, line and resolved target. The invariant rule engine
 * checks these against import-ban and module-boundary rules.
 */
export interface FileImport {
  /** The module specifier (e.g. "lodash", "./foo", "@scope/pkg") */
  moduleSpecifier: string;
  /** Whether this is a static import */
  isStatic: boolean;
  /** Whether this is a dynamic import() */
  isDynamic: boolean;
  /** Whether this is a require() call */
  isRequire: boolean;
  /** Source line number */
  line: number;
  /**
   * Where the import graph resolved this specifier (project-relative), using
   * the project's own resolution: ESM `.js` specifiers of .ts files, tsconfig
   * paths/baseUrl, index files. `null`: resolved to no project file (a
   * package, an unresolved alias). Absent: not resolved by the graph (a
   * dynamic import or require), so the engine resolves it itself.
   */
  resolvedPath?: string | null;
}


// ── import-ban checker ────────────────────────────────────────────────────

function checkImportBan(
  rule: ImportBanRule,
  filePath: string,
  imports: FileImport[]
): RuleViolation[] {
  const violations: RuleViolation[] = [];

  // If the file is in the except list, skip
  if (rule.except && matchesAny(rule.except, filePath)) {
    return violations;
  }
  // A ban scoped to a language judges only that language's files: Node's `path` is not Go's.
  if (rule.language && LanguageRegistry.getInstance().getAdapterForFile(filePath)?.name !== rule.language) {
    return violations;
  }

  for (const imp of imports) {
    if (matchesPattern(rule.module, imp.moduleSpecifier)) {
      violations.push({
        ruleId: rule.id,
        kind: 'import-ban',
        severity: rule.severity,
        message: findingMessage(rule, `Import of banned module "${imp.moduleSpecifier}"`),
        file: filePath,
        line: imp.line,
        // §7 — one symbol: the banned module specifier is what located this
        // finding, so two import-bans in one file do not collapse to one
        // fingerprint. `importSpecifier` stays for the emitted JSON contract.
        symbol: imp.moduleSpecifier,
        importSpecifier: imp.moduleSpecifier,
      });
    }
  }

  return violations;
}

// ── module-boundary checker ───────────────────────────────────────────────

function checkModuleBoundary(
  rule: ModuleBoundaryRule,
  filePath: string,
  imports: FileImport[],
  resolveImportPath: (fromFile: string, specifier: string) => string | null
): RuleViolation[] {
  const violations: RuleViolation[] = [];

  // Only check files matching `from`
  if (!matchesPattern(rule.from, filePath)) {
    return violations;
  }

  for (const imp of imports) {
    // The graph's resolution when it found the file; otherwise the engine's own.
    // The graph resolves against the run's known file set, so a file added since
    // the index's last sync comes back null in a scoped run, though it exists.
    const resolved = imp.resolvedPath ?? resolveImportPath(filePath, imp.moduleSpecifier);
    if (resolved && matchesPattern(rule.to, resolved)) {
      violations.push({
        ruleId: rule.id,
        kind: 'module-boundary',
        severity: rule.severity,
        message: findingMessage(rule, `File "${filePath}" imports "${imp.moduleSpecifier}" which matches forbidden boundary "${rule.to}"`),
        file: filePath,
        line: imp.line,
        // §7 — one symbol: the banned module specifier locates this finding.
        symbol: imp.moduleSpecifier,
        importSpecifier: imp.moduleSpecifier,
      });
    }
  }

  return violations;
}

// ── Resolve import paths ──────────────────────────────────────────────────

/**
 * Resolve a relative import specifier to an absolute repo-relative path.
 * Returns null if the specifier is an external package (node_modules).
 */
function resolveRelativeImport(fromFile: string, specifier: string): string | null {
  // External package — not a boundary concern
  if (!specifier.startsWith('.') && !specifier.startsWith('/')) {
    return null;
  }

  // Normalize: resolve relative to the importing file's directory
  const fromDir = fromFile.substring(0, fromFile.lastIndexOf('/'));
  const parts = (fromDir ? fromDir + '/' : '') + specifier;
  const segments = parts.split('/');
  const resolved: string[] = [];

  for (const seg of segments) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') {
      resolved.pop();
      continue;
    }
    resolved.push(seg);
  }

  // Add common extensions if none present
  const result = resolved.join('/');
  if (!result.match(/\.(ts|tsx|js|jsx|mjs|cjs)$/)) {
    return null; // caller should try with extensions
  }

  return result;
}

/**
 * Try to resolve an import specifier to a file path, trying common extensions.
 * An ESM specifier written with a JS extension (`./x.js`) also names `./x.ts`.
 *
 * @param fromFile - The importing file, relative to the project.
 * @param specifier - The import specifier.
 * @param projectDir - The project root the relative paths sit under.
 * @param fileExists - Existence check for an absolute path.
 * @returns The resolved project-relative path, or null.
 */
function resolveImportPath(fromFile: string, specifier: string, projectDir: string | undefined, fileExists: (absPath: string) => boolean): string | null {
  const base = resolveRelativeImport(fromFile, specifier);
  if (base) {
    const prefix = projectDir ? `${projectDir}/` : '';
    if (fileExists(prefix + base)) return base;
    const jsExt = base.match(/\.(js|jsx|mjs|cjs)$/);
    if (jsExt) {
      const stem = base.slice(0, -jsExt[0].length);
      for (const ext of ['.ts', '.tsx', '.mts', '.cts']) {
        if (fileExists(prefix + stem + ext)) return stem + ext;
      }
    }
    return null;
  }

  // Try adding extensions
  const fromDir = fromFile.substring(0, fromFile.lastIndexOf('/'));
  const parts = (fromDir ? fromDir + '/' : '') + specifier;
  const segments = parts.split('/');
  const resolved: string[] = [];

  for (const seg of segments) {
    if (seg === '.' || seg === '') continue;
    if (seg === '..') {
      resolved.pop();
      continue;
    }
    resolved.push(seg);
  }

  const basePath = resolved.join('/');
  const prefix = projectDir ? `${projectDir}/` : '';

  // Check extensions
  for (const ext of ['.ts', '.tsx', '.js', '.jsx']) {
    const candidate = prefix + basePath + ext;
    if (fileExists(candidate)) return basePath + ext;
  }

  // Try index files
  for (const ext of ['.ts', '.tsx', '.js', '.jsx']) {
    const candidate = prefix + basePath + '/index' + ext;
    if (fileExists(candidate)) return basePath + '/index' + ext;
  }

  return null;
}

/** One caller of a callee, as call-constraint judges it. */
type CallerRow = { filePath: string; callerName: string; calleeName: string; line: number };

/** A `function_calls JOIN functions` row. */
type CallerQueryRow = { caller_name: string; file_path: string; callee_name: string; line_number: number; metadata_json: string | null };

/**
 * Where a caller calls the callee: the first of the function row's
 * `callSites` naming it, or the caller's declaration line when no site does
 * (a callee reached only through a namespace alias, or a row indexed before
 * sites were stored) — never line 1 of the file.
 *
 * @param row - The caller/callee row with the caller's line and metadata.
 * @returns The line to report.
 */
function callLine(row: CallerQueryRow): number {
  let sites: Array<{ callee: string; line: number }> | undefined;
  try {
    sites = row.metadata_json ? JSON.parse(row.metadata_json).callSites : undefined;
  } catch {
    sites = undefined;
  }
  return sites?.find((c) => c.callee === row.callee_name)?.line ?? row.line_number;
}

// ── call-constraint checker ──────────────────────────────────────────────

function checkCallConstraint(
  rule: CallConstraintRule,
  scopedCallers: Array<CallerRow>,
  projectDir: string
): RuleViolation[] {
  const violations: RuleViolation[] = [];

  // Parse callee: 'path/glob#name' or just 'name'
  const calleeParts = parseCallee(rule.callee);
  const calleeGlob = calleeParts.pathGlob;
  const calleeName = calleeParts.functionName;

  // The call-graph `file_path` is stored absolute, but every invariant glob
  // (`allowFrom`/`denyFrom`/`callee#path`) is authored against repo-relative
  // paths — the same contract the per-file rules follow after `checkRules`
  // normalizes `files`. Normalize once so an absolute DB path never silently
  // fails the glob (a caller in `src/services/**` would otherwise be flagged
  // against `allowFrom: ["src/services/**"]`).
  const normalize = (fp: string): string =>
    path.isAbsolute(fp) ? path.relative(projectDir, fp) : fp.replace(/^\.\//, '');

  // Filter callers that target this callee
  const matchingCallers = scopedCallers.filter(c => {
    if (calleeName && c.calleeName !== calleeName) return false;
    if (calleeGlob && !matchesPattern(calleeGlob, normalize(c.filePath))) return false;
    return true;
  });

  if (matchingCallers.length === 0) return violations;

  const push = (call: CallerRow, filePath: string, fallback: string): void => {
    violations.push({
      ruleId: rule.id,
      kind: 'call-constraint',
      severity: rule.severity,
      message: findingMessage(rule, fallback),
      file: filePath,
      line: call.line,
      symbol: call.callerName,
      callee: call.calleeName,
      caller: call.callerName,
    });
  };

  if (rule.allowFrom) {
    // Only allowFrom files may call — all others are violations
    for (const call of matchingCallers) {
      const filePath = normalize(call.filePath);
      if (matchesNone(rule.allowFrom, filePath)) {
        push(call, filePath, `Caller "${call.callerName}" in "${filePath}" is not in the allow-list for callee "${call.calleeName}"`);
      }
    }
  } else if (rule.denyFrom) {
    // denyFrom files may NOT call — any match is a violation
    for (const call of matchingCallers) {
      const filePath = normalize(call.filePath);
      if (matchesAny(rule.denyFrom, filePath)) {
        push(call, filePath, `Caller "${call.callerName}" in "${filePath}" is denied from calling "${call.calleeName}"`);
      }
    }
  }

  return violations;
}

interface CalleeParts {
  pathGlob: string | null;
  functionName: string;
}

function parseCallee(callee: string): CalleeParts {
  const hashIdx = callee.lastIndexOf('#');
  if (hashIdx >= 0) {
    return {
      pathGlob: callee.substring(0, hashIdx) || null,
      functionName: callee.substring(hashIdx + 1),
    };
  }
  return { pathGlob: null, functionName: callee };
}

// ── naming checker ────────────────────────────────────────────────────────

function checkNaming(
  rule: NamingRule,
  filePath: string,
  exportedSymbols: Array<{ name: string; line: number; kind?: string | null }>
): RuleViolation[] {
  const violations: RuleViolation[] = [];

  if (!matchesPattern(rule.path, filePath)) {
    return violations;
  }

  let regex: RegExp;
  try {
    regex = new RegExp(rule.exports);
  } catch {
    return violations; // invalid regex should have been caught by validation
  }

  const kinds = rule.exportKinds && rule.exportKinds.length > 0 ? new Set<string>(rule.exportKinds) : null;
  for (const sym of exportedSymbols) {
    // A kind-scoped rule skips exports of another kind; `null` is "not a
    // function export" (a constant, type, class). An export whose kind was
    // never computed (`undefined`) is still judged: unknown is not "other".
    if (kinds && sym.kind !== undefined && (sym.kind === null || !kinds.has(sym.kind))) {
      continue;
    }
    // Non-Latin identifiers are unclassifiable by Latin casing conventions — skip
    if (/[^\p{Script=Latin}\p{N}_$]/u.test(sym.name)) {
      continue;
    }
    if (!regex.test(sym.name)) {
      violations.push({
        ruleId: rule.id,
        kind: 'naming',
        severity: rule.severity,
        message: findingMessage(rule, `Exported symbol "${sym.name}" does not match naming convention "${rule.exports}"`),
        file: filePath,
        line: sym.line,
        symbol: sym.name,
      });
    }
  }

  return violations;
}

// ── ast-pattern checker ────────────────────────────────────────────────────

/**
 * Map rule language to ast-grep language key.
 * 'typescript' → 'tsx' (handles both .ts and .tsx)
 * 'javascript' → 'javascript'
 * 'go' → unsupported in @ast-grep/napi, but kept in the type for the schema
 */
const AST_GREP_LANGUAGES: Readonly<Record<string, string>> = {
  typescript: 'tsx',
  javascript: 'javascript',
  go: 'go',
};

function astGrepLanguage(lang: string): string {
  return AST_GREP_LANGUAGES[lang] ?? 'tsx';
}

function checkAstPattern(
  rule: AstPatternRule,
  filePath: string,
  source: string
): RuleViolation[] {
  const violations: RuleViolation[] = [];

  // Check path glob filter
  if (rule.path && !matchesPattern(rule.path, filePath)) {
    return violations;
  }

  const lang = astGrepLanguage(rule.language || 'typescript');
  let root: ReturnType<typeof sg.parse>;
  try {
    root = sg.parse(lang, source);
  } catch {
    // Unsupported language or parse error — skip this file
    return violations;
  }

  const rootNode = root.root();
  // A code snippet or an ast-grep rule object: findAll takes either.
  const matches = rootNode.findAll(rule.pattern as Parameters<typeof rootNode.findAll>[0]);

  for (const match of matches) {
    const range = match.range();
    violations.push({
      ruleId: rule.id,
      kind: 'ast-pattern',
      severity: rule.severity,
      message: findingMessage(rule, `AST pattern matched: "${match.text()}"`),
      file: filePath,
      line: range.start.line + 1,   // ast-grep lines are 0-based
      column: range.start.column + 1, // ast-grep columns are 0-based
      symbol: String(match.kind()),
    });
  }

  return violations;
}

// ── style-mechanism checker ────────────────────────────────────────────────

/**
 * Enforce that style declarations in matching files only use allowed mechanisms.
 * Queries the style_declarations table in the CodeIndexDB.
 */
function checkStyleMechanisms(
  rules: StyleMechanismRule[],
  files: string[],
  indexHandle: IndexHandle
): RuleViolation[] {
  if (rules.length === 0) return [];
  const violations: RuleViolation[] = [];

  // One query over the union of every rule's path-filtered files — a per-rule
  // query loop is the N+1 the loop-query rule flags. Each rule's allow-set and
  // path filter are then applied in JS over the single result.
  const applicable = files.filter((file) => rules.some((rule) => !rule.path || matchesPattern(rule.path, file)));
  if (applicable.length === 0) return violations;

  let rows: Array<{ mechanism: string; file_path: string; line: number }>;
  try {
    const clause = chunkedInClause('file_path', applicable);
    rows = indexHandle.query(`
      SELECT DISTINCT mechanism, file_path, line
      FROM style_declarations
      WHERE ${clause}
      ORDER BY file_path, line
    `, applicable) as Array<{ mechanism: string; file_path: string; line: number }>;
  } catch {
    // Table may not exist yet (no style index built)
    return violations;
  }

  for (const rule of rules) {
    const allowedSet = new Set(rule.allow);
    // One violation per file: the first disallowed mechanism in line order.
    const reported = new Set<string>();
    for (const row of rows) {
      if (rule.path && !matchesPattern(rule.path, row.file_path)) continue;
      if (reported.has(row.file_path)) continue;
      if (allowedSet.has(row.mechanism)) continue;
      reported.add(row.file_path);
      violations.push({
        ruleId: rule.id,
        kind: 'style-mechanism',
        severity: rule.severity,
        message: findingMessage(rule, `Style mechanism "${row.mechanism}" is not allowed (allowed: ${rule.allow.join(', ')})`),
        file: row.file_path,
        line: row.line,
      });
    }
  }

  return violations;
}

// ── no-raw-values checker ──────────────────────────────────────────────────

/**
 * Enforce that designated CSS properties reference a design token.
 * A declaration whose normalized_value is not in allowValues AND has no
 * token_ref is a violation.
 */
function checkNoRawValuesRules(
  rules: NoRawValuesRule[],
  files: string[],
  indexHandle: IndexHandle
): RuleViolation[] {
  if (rules.length === 0) return [];
  const violations: RuleViolation[] = [];

  // One query over the union of every rule's path-filtered files — a per-rule
  // query loop is the N+1 the loop-query rule flags. Each rule's properties and
  // allow-values are then applied in JS over the single result.
  const applicable = files.filter((file) => rules.some((rule) => !rule.path || matchesPattern(rule.path, file)));
  if (applicable.length === 0) return violations;

  let rows: Array<{
    property: string;
    raw_value: string;
    normalized_value: string | null;
    file_path: string;
    line: number;
    token_ref: string | null;
  }>;
  try {
    const clause = chunkedInClause('file_path', applicable);
    // `token_ref` is selected in the same query so the "has a token ref" check
    // is a Set membership test, not a per-row query (the nested N+1).
    rows = indexHandle.query(`
      SELECT property, raw_value, normalized_value, file_path, line, token_ref
      FROM style_declarations
      WHERE ${clause}
      ORDER BY file_path, line
    `, applicable) as Array<{
      property: string;
      raw_value: string;
      normalized_value: string | null;
      file_path: string;
      line: number;
      token_ref: string | null;
    }>;
  } catch {
    // Table may not exist yet (no style index built)
    return violations;
  }

  // The set of (file, line, property) declarations that carry a token ref —
  // the exact predicate the old per-row query checked.
  const tokenRefKeys = new Set<string>();
  for (const row of rows) {
    if (row.token_ref != null) tokenRefKeys.add(`${row.file_path} ${row.line} ${row.property}`);
  }

  for (const rule of rules) {
    const propertiesSet = new Set(rule.properties);
    const allowValuesSet = new Set(rule.allowValues ?? []);
    for (const row of rows) {
      if (rule.path && !matchesPattern(rule.path, row.file_path)) continue;
      if (!propertiesSet.has(row.property)) continue;

      const normVal = row.normalized_value ?? row.raw_value;
      if (allowValuesSet.has(normVal) || allowValuesSet.has(row.raw_value)) continue;

      if (tokenRefKeys.has(`${row.file_path} ${row.line} ${row.property}`)) continue; // has a token ref — allowed

      violations.push({
        ruleId: rule.id,
        kind: 'no-raw-values',
        severity: rule.severity,
        message: findingMessage(rule, `CSS property "${row.property}" has raw value "${row.raw_value}" — use a design token`),
        file: row.file_path,
        line: row.line,
        symbol: row.property,
      });
    }
  }

  return violations;
}

// ── Exported symbol extraction ────────────────────────────────────────────


// ── Main rule checking ────────────────────────────────────────────────────

/**
 * Input to the invariant rule engine: the rules from `.codeauditor.json`, the
 * files to check, the project directory, and optional index and source-reader
 * handles for the rules that need them.
 */
export interface RuleEngineOptions {
  /** The invariant rules to enforce */
  rules: InvariantRule[];
  /** Files to check (repo-relative paths) */
  files: string[];
  /** IndexHandle for call-graph and style lookups (pipeline DB handle). */
  indexHandle?: IndexHandle;
  /** Base project directory for resolving absolute paths */
  projectDir: string;
  /**
   * Optional on-demand reader of absolute file path → source text.
   * When provided, ast-pattern uses this instead of calling readFileSync.
   */
  readSource?: (filePath: string) => string | undefined;
  /**
   * Optional set of known absolute file paths (for existence checks).
   * When provided, resolveImportPath checks membership here instead of
   * calling readFileSync as a file-existence probe.
   */
  knownFiles?: Set<string>;
  /**
   * Pre-extracted file data from AST (replaces regex extractImports/extractExportedSymbols).
   * Keys are repo-relative file paths. When provided, regex extraction is skipped.
   */
  fileData?: Map<string, { imports: FileImport[]; exports: Array<{ name: string; line: number; kind?: string | null }> }>;
  /**
   * True when this is a diff-scoped audit (`code-audit changed`). When set, the
   * in-scope file set is pushed into the call-graph query as a `file_path IN (...)`
   * clause instead of a JS post-filter (which would still be a no-op over the full
   * corpus on a full audit). When unset, `files` is the full discovered list and
   * the query is not restricted.
   */
  isScoped?: boolean;
}

/**
 * Check all rules against all specified files.
 * import-ban, module-boundary, and naming are per-file.
 * call-constraint queries the full index for callers.
 *
 * @param options - Rule engine options (rules, files, index handle, project dir).
 * @returns The rule-check result with violations and errors.
 */
export function checkRules(options: RuleEngineOptions): RuleCheckResult {
  const { rules, files, indexHandle, projectDir, readSource, knownFiles, fileData: preExtractedFileData, isScoped } = options;
  const violations: RuleViolation[] = [];
  const errors: string[] = [];

  if (rules.length === 0) {
    return { rules, violations, errors };
  }

  // Group rules by kind for efficient checking
  const importBans = rules.filter(r => r.kind === 'import-ban') as ImportBanRule[];
  const callConstraints = rules.filter(r => r.kind === 'call-constraint') as CallConstraintRule[];
  const moduleBoundaries = rules.filter(r => r.kind === 'module-boundary') as ModuleBoundaryRule[];
  const namingRules = rules.filter(r => r.kind === 'naming') as NamingRule[];
  const astPatterns = rules.filter(r => r.kind === 'ast-pattern') as AstPatternRule[];
  const styleMechanisms = rules.filter(r => r.kind === 'style-mechanism') as StyleMechanismRule[];
  const noRawValues = rules.filter(r => r.kind === 'no-raw-values') as NoRawValuesRule[];

  // Pre-extract imports and exports for all files
  interface FileData {
    imports: FileImport[];
    exports: Array<{ name: string; line: number; kind?: string | null }>;
  }

  const fileDataMap = new Map<string, FileData>();

  // Adjust file paths to be relative to project dir for reading
  for (const file of files) {
    // Strip any leading './' for consistency
    let normalized = file.replace(/^\.\//, '');

    // Make absolute paths relative to projectDir so glob patterns match
    if (path.isAbsolute(normalized)) {
      normalized = path.relative(projectDir, normalized);
    }

    if (preExtractedFileData) {
      // Use pre-extracted data from AST (B1: replaces regex extraction)
      const data = preExtractedFileData.get(normalized);
      if (data) {
        fileDataMap.set(normalized, data);
      }
    } else {
      // fileData is required (provided by the pipeline via function-index AST extraction).
      // Standalone callers must populate fileData from AST before calling checkRules.
      errors.push(`No fileData provided for ${file}. File data must be extracted from AST (not raw source).`);
    }
  }

  // 1. import-ban checks
  for (const rule of importBans) {
    for (const [filePath, data] of fileDataMap) {
      violations.push(...checkImportBan(rule, filePath, data.imports));
    }
  }

  // 2. module-boundary checks. A file is known when the run knows it, or when
  // the run's own source reader can read it (a file added since the index's
  // last sync); never a raw fs probe, so in-memory runs stay in memory.
  const fileExists = (absPath: string): boolean =>
    (knownFiles?.has(absPath) ?? false) || (readSource !== undefined && readSource(absPath) !== undefined);
  for (const rule of moduleBoundaries) {
    for (const [filePath, data] of fileDataMap) {
      violations.push(
        ...checkModuleBoundary(rule, filePath, data.imports, (from, spec) => resolveImportPath(from, spec, projectDir, fileExists))
      );
    }
  }

  // 3. naming checks
  for (const rule of namingRules) {
    for (const [filePath, data] of fileDataMap) {
      violations.push(...checkNaming(rule, filePath, data.exports));
    }
  }

  // 4. call-constraint checks — requires DB
  if (callConstraints.length > 0 && indexHandle) {
    try {
      const scopedCallers = getScopedCallers(indexHandle, files, isScoped);
      for (const rule of callConstraints) {
        violations.push(...checkCallConstraint(rule, scopedCallers, projectDir));
      }
    } catch (err: any) {
      errors.push(`Error checking call-constraints: ${err.message}`);
    }
  }

  // 5. ast-pattern checks — uses @ast-grep/napi
  if (astPatterns.length > 0) {
    for (const rule of astPatterns) {
      for (const file of files) {
        const stripped = file.replace(/^\.\//, '');
        const fullPath = path.isAbsolute(stripped) ? stripped : `${projectDir}/${stripped}`;
        // The rule's `path` glob is authored repo-relative, like every other kind's.
        const normalized = path.isAbsolute(stripped) ? path.relative(projectDir, stripped) : stripped;
        try {
          const source = readSource?.(fullPath);
          if (!source) continue;
          violations.push(...checkAstPattern(rule, normalized, source));
        } catch (err: any) {
          errors.push(`Error running ast-pattern "${rule.id}" on ${file}: ${err.message}`);
        }
      }
    }
  }

  // 6. style-mechanism and no-raw-values checks — require DB (style index)
  if (indexHandle) {
    const scopedPaths = files.map(f => f.replace(/^\.\//, ''));

    // Batch the per-kind queries: each kind runs ONE query over the union of its
    // rules' files, then partitions per rule in JS. A per-rule query loop is the
    // N+1 the loop-query rule flags.
    violations.push(...checkStyleMechanisms(styleMechanisms, scopedPaths, indexHandle));
    violations.push(...checkNoRawValuesRules(noRawValues, scopedPaths, indexHandle));
  }

  return { rules, violations, errors };
}

/**
 * Get all callers from the DB that are within the scoped files.
 * Returns [caller, callee] pairs for checking against constraints.
 *
 * When `isScoped` is true (diff audit), the in-scope file set is pushed into the
 * SQL as a chunked `f.file_path IN (...)` clause so out-of-scope callers are
 * never fetched. On a full audit `isScoped` is false and `files` is the full
 * discovered list, so a JS filter would be a no-op; the query is left
 * unrestricted (equivalent result, fewer bind params).
 */
function getScopedCallers(
  indexHandle: IndexHandle,
  scopedFiles: string[],
  isScoped?: boolean
): Array<CallerRow> {
  const mapRows = (rows: CallerQueryRow[]): CallerRow[] =>
    rows.map(r => ({
      filePath: r.file_path,
      callerName: r.caller_name,
      calleeName: r.callee_name,
      line: callLine(r),
    }));

  if (isScoped && scopedFiles.length > 0) {
    const chunks: string[][] = [];
    for (let i = 0; i < scopedFiles.length; i += SQLITE_MAX_VARIABLES) {
      chunks.push(scopedFiles.slice(i, i + SQLITE_MAX_VARIABLES));
    }
    const clause = chunks
      .map(c => `f.file_path IN (${c.map(() => '?').join(', ')})`)
      .join(' OR ');
    const rows = indexHandle.query(`
      SELECT DISTINCT f.name as caller_name, f.file_path, fc.callee_name, f.line_number, f.metadata_json
      FROM function_calls fc
      JOIN functions f ON f.id = fc.caller_id
      WHERE ${clause}
    `, scopedFiles) as CallerQueryRow[];
    return mapRows(rows);
  }

  const rows = indexHandle.query(`
    SELECT DISTINCT f.name as caller_name, f.file_path, fc.callee_name, f.line_number, f.metadata_json
    FROM function_calls fc
    JOIN functions f ON f.id = fc.caller_id
  `) as CallerQueryRow[];

  // If scoped files provided, filter to those files
  if (scopedFiles.length > 0) {
    const fileSet = new Set(scopedFiles.map(f => f.replace(/^\.\//, '')));
    return mapRows(rows.filter(r => fileSet.has(r.file_path)));
  }

  return mapRows(rows);
}

/** Clear the matcher cache (useful for tests) */
export function clearMatcherCache(): void {
  matcherCache.clear();
}
