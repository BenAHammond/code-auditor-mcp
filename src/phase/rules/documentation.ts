/**
 * Spec 68 §3.2 — the documentation rules, migrated to `analyze(ctx)`.
 *
 * These five rules (`function-documentation`, `parameter-documentation`,
 * `return-documentation`, `class-documentation`, `method-documentation`) were
 * the per-file AST checks inside `UniversalDocumentationAnalyzer`; now they read
 * the `file-symbols` fact and do pure comparison over plain data. The tree died
 * with the file — the producer pre-computed the two skip signals a rule cannot
 * derive from symbol fields (`isAnonymousOrCallback`, `isNonPublic`) where the
 * parent chain and method node still existed.
 *
 * `file-documentation` is *not* here: it is a file-level rule (a leading
 * header comment), not a symbol-level one, and reads a fact kind
 * (`file-symbols` carries symbols, not files) the migration map dispositions
 * RENEW. It stays on the legacy path until its own fact lands.
 *
 * Config resolution mirrors the legacy analyzer's `{...DEFAULT, ...config}`
 * merge, but the defaults are re-declared here (the legacy class is deleted in
 * §15, and the rule must not reach across the phase boundary to import it). The
 * §10 bridge (`resolvePhaseThresholds`) already merges the same default into
 * `ctx.thresholds`, so the merge is idempotent in production and load-bearing
 * only for the parity test, which passes raw config to both sides.
 *
 * The three rules read only their tuning thresholds; §10 removed the
 * `requireParamDocs` / `requireReturnDocs` opt-in gates — these rules now fire
 * unconditionally, so the two booleans are gone from this config surface.
 */

import { dirname } from 'node:path';
import { baseTypeName } from '../../languages/typeName.js';
import { declareNeeds } from '../languageCoverage.js';
import type {
  RuleDefinition,
  Finding,
  FileSymbols,
  GoDeclarationDocFact,
  FileFunctionSymbol,
  FileClassSymbol,
  FileMethodSymbol,
  ThresholdValues,
} from '../types.js';
import type { Severity } from '../../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';

/** Whether a symbol is documented reads the same `file-symbols` fact in
 *  TypeScript and Go (a Go doc comment is the `//` block above the
 *  declaration). Lua symbols are not in `file-symbols` yet. */

/** What a language calls the declaration a \`class\` file symbol records: Go
 *  declares types (structs, interfaces), not classes. */
function declaredTypeNoun(file: string): string {
  return file.endsWith('.go') ? 'Type' : 'Class';
}

const SYMBOL_DOC_NEEDS = declareNeeds({
  typescript: { reads: ['file-symbols'] },
  // Go also reads every top-level declaration with its go/doc comment text:
  // types of any kind (interfaces, named types), and the comment's form.
  go: { reads: ['file-symbols', 'go-declaration-docs'] },
  lua: { unsupported: true },
});

/** `@param` / `@returns` tags: Go documents a symbol with one comment and no
 *  tags, so the tag rules do not apply to it. */
const DOC_TAG_NEEDS = declareNeeds({
  typescript: { reads: ['file-symbols'] },
  go: { inapplicable: 'jsdoc-tag' },
  lua: { unsupported: true },
});

/** Any documentation rule's needs (the slice's rule array is heterogeneous). */
type DocumentationNeeds = typeof SYMBOL_DOC_NEEDS | typeof DOC_TAG_NEEDS;

/** The config surface the migrated rules read (the subset of the legacy
 *  `DocumentationAnalyzerConfig` that gates or filters a *finding*). */
interface DocumentationConfig {
  requireFunctionDocs: boolean;
  requireClassDocs: boolean;
  scope: 'public' | 'all';
  docsMinLines: number;
  exemptPatterns: string[];
}

/**
 * The documentation defaults, re-declared from
 * `DEFAULT_DOCUMENTATION_CONFIG` (UniversalDocumentationAnalyzer.ts). The full
 * object carries fields these rules do not read (`requireFileDocs`,
 * `fileHeaders`, `headerSkipGlobs`, `checkExportedOnly`, `minDescriptionLength`);
 * only the finding-relevant subset is reproduced, with the `exemptPatterns`
 * list verbatim so the file-level skip matches the legacy analyzer exactly.
 */
const DOCUMENTATION_DEFAULTS: DocumentationConfig = {
  requireFunctionDocs: true,
  requireClassDocs: true,
  scope: 'public',
  docsMinLines: 5,
  exemptPatterns: [
    // No test-file patterns: tests are decided by `excludePaths` alone.
    '\\.d\\.ts$',
    'mock',
    'fixture',
    '\\.tsx$',
    '\\.jsx$',
    '/(page|layout|loading|error|route|template|not-found|default|middleware)\\.(ts|tsx|js|jsx|mjs|cjs)$',
  ],
};

/** Merge the (default-merged) thresholds onto the documentation defaults. */
function resolveConfig(t: ThresholdValues): DocumentationConfig {
  const merged = { ...DOCUMENTATION_DEFAULTS, ...(t as Record<string, unknown>) } as DocumentationConfig;
  return {
    ...merged,
    scope: merged.scope ?? 'public',
    docsMinLines: typeof merged.docsMinLines === 'number' ? merged.docsMinLines : 5,
  };
}

/** One finding, in the unified shape §7 converges on. The `ruleId`/`severity`
 *  string literals sit at every emit site so the severity-ledger conformance
 *  scan (which pairs `ruleId:`/`severity:` object literals) sees them — the six
 *  documentation rules all ship at `high`. */
function finding(f: {
  ruleId: string;
  severity: Severity;
  message: string;
  file: string;
  line: number;
  column: number | undefined;
  symbol: string;
}): Finding {
  return f;
}

const META = RULE_REGISTRY;

// ── R1 file-level skip (config-driven, per-symbol since each symbol carries its file) ─

/**
 * True when a file path matches any exempt pattern (case-insensitive regex).
 *
 * @param name - The file path to test.
 * @param patterns - The exempt regex patterns.
 * @returns True when `name` matches at least one pattern.
 */
export function isExempt(name: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    const regex = new RegExp(pattern, 'i');
    return regex.test(name);
  });
}

// ── Spec-49 documentation substance (re-homed; the legacy analyzer is deleted in §15) ─

const PLACEHOLDER_DOC_PATTERN = /^@?\s*(TODO|FIXME|XXX|TBD|WIP|STUB|PLACEHOLDER)\b/i;

const DOC_STOP_WORDS = new Set([
  'the', 'a', 'an', 'this', 'that', 'these', 'those', 'and', 'or', 'of', 'to',
  'in', 'on', 'for', 'with', 'is', 'are', 'was', 'were', 'be', 'been', 'by',
  'as', 'at', 'from', 'it', 'its',
]);

/** True when the doc comment contains substantive descriptive prose. */
function isSubstantiveDoc(doc: string): boolean {
  const raw = doc
    .replace(/\/\*\*?|\*\//g, ' ')
    .replace(/^\s*\*+\s?/gm, ' ');
  const trimmed = raw.trim();
  if (!trimmed) return false;

  if (PLACEHOLDER_DOC_PATTERN.test(trimmed)) return false;

  const prose = trimmed
    .replace(/@\w+\s*(\{[^}]*\})?/g, ' ')
    .replace(/[^A-Za-z0-9]+/g, ' ')
    .toLowerCase();
  const words = prose.split(/\s+/).filter((w) => w.length >= 2 && !DOC_STOP_WORDS.has(w));
  return words.length > 0;
}

/** True when `name` is a plain identifier (valid @param target). */
function isPlainIdentifierName(name: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name);
}

/**
 * The parameter names a doc comment's `@param` tags document. A tag's type is
 * read with balanced braces (`{{ id: string }[]}`), and the optional forms
 * `[name]` and `[name=default]` name `name`.
 *
 * @param doc - The doc comment text.
 * @returns The documented names, lower-cased.
 */
export function documentedParamNames(doc: string): Set<string> {
  const names = new Set<string>();
  const tag = /@param\b/gi;
  for (let m = tag.exec(doc); m; m = tag.exec(doc)) {
    let i = m.index + m[0].length;
    while (/\s/.test(doc[i] ?? '')) i++;
    if (doc[i] === '{') {
      for (let depth = 0; i < doc.length; i++) {
        if (doc[i] === '{') depth++;
        else if (doc[i] === '}' && --depth === 0) { i++; break; }
      }
      while (/\s/.test(doc[i] ?? '')) i++;
    }
    const name = /^\[?\s*([A-Za-z_$][A-Za-z0-9_$]*)/.exec(doc.slice(i));
    if (name) names.add(name[1].toLowerCase());
  }
  return names;
}

/** Which parameters are missing documentation. */
function checkParameterDocumentation(doc: string, paramNames: string[]): string[] {
  const documented = documentedParamNames(doc);
  return paramNames.filter((param) => isPlainIdentifierName(param) && !documented.has(param.toLowerCase()));
}

/** True when the doc comment carries a @returns/@return tag. */
function hasReturnDocumentation(doc: string): boolean {
  return /@returns?\b/i.test(doc);
}

// ── Shared iteration ─────────────────────────────────────────────────────────

/**
 * The function/method items eligible for the param/return *tag* checks. This is
 * the `analyzeFunctionDocumentation` loop of the legacy analyzer: standalone
 * functions AND methods, each not skipped (`isAnonymousOrCallback` for
 * functions, `isNonPublic || !isExported` for methods), at or above the
 * `docsMinLines` size gate, and *carrying a substantive doc* (tag completeness
 * is only checked on a doc that already exists).
 */
interface TagItem {
  name: string;
  file: string;
  line: number;
  column?: number;
  parameterNames: string[];
  returnType?: string;
  jsDoc: string;
}

function tagEligibleItems(symbols: FileSymbols[], cfg: DocumentationConfig): TagItem[] {
  const out: TagItem[] = [];
  for (const s of symbols) {
    if (isExempt(s.file, cfg.exemptPatterns)) continue;

    if (s.kind === 'function') {
      const f = s as FileFunctionSymbol;
      if (f.isAnonymousOrCallback) continue;
      if (cfg.scope === 'public' && !f.isExported) continue;
      if (f.lineCount < cfg.docsMinLines) continue;
      const doc = f.jsDoc || '';
      if (!isSubstantiveDoc(doc)) continue;
      out.push({ name: f.name, file: f.file, line: f.line, column: f.column, parameterNames: f.parameterNames, returnType: f.returnType, jsDoc: doc });
    } else if (s.kind === 'class') {
      const cls = s as FileClassSymbol;
      for (const m of cls.methods) {
        if (cfg.scope === 'public' && (m.isNonPublic || !cls.isExported)) continue;
        if (m.lineCount < cfg.docsMinLines) continue;
        const doc = m.jsDoc || '';
        if (!isSubstantiveDoc(doc)) continue;
        out.push({ name: m.name, file: cls.file, line: m.line, column: m.column, parameterNames: m.parameterNames, returnType: m.returnType, jsDoc: doc });
      }
    }
  }
  return out;
}

// ── Go doc comment form (golint/revive `exported`) ───────────────────────────

/** Articles golint lets a type's doc comment open with ("A Store …"). */
const LEADING_ARTICLE = /^(?:A|An|The) /;

/** True when a go/doc comment text starts with the declared name, as go/doc's
 *  convention asks ("Lookup returns …"). A type's comment may open with an
 *  article first. */
function startsWithName(doc: string, name: string, allowArticle: boolean): boolean {
  const text = allowArticle ? doc.replace(LEADING_ARTICLE, '') : doc;
  return text.startsWith(name) && (text.length === name.length || /\s/.test(text[name.length]));
}

/**
 * The exported Go declarations of one kind whose doc comment exists but does
 * not start with the name (the missing-comment case is judged separately).
 *
 * @param facts - The run's `go-declaration-docs` fact.
 * @param kind - Which declarations to judge (a method also needs an exported receiver).
 * @param cfg - The documentation config (its exempt patterns apply).
 * @returns The declarations whose comment does not open with their name.
 */
function misformedGoDocs(
  facts: readonly GoDeclarationDocFact[],
  kind: GoDeclarationDocFact['kind'],
  cfg: DocumentationConfig,
): GoDeclarationDocFact[] {
  return facts.filter((d) => d.kind === kind && d.exported && d.doc !== null
    && isSubstantiveDoc(d.doc) && !isExempt(d.file, cfg.exemptPatterns)
    && !(kind === 'method' && !isExportedGoName(d.receiver ?? ''))
    && !startsWithName(d.doc, d.name, kind === 'type'));
}

/** Go's export rule: an identifier is exported when it starts upper-case. */
function isExportedGoName(name: string): boolean {
  return /^\p{Lu}/u.test(name);
}

// ── function-documentation ───────────────────────────────────────────────────

const functionDocumentation: RuleDefinition<typeof SYMBOL_DOC_NEEDS> = {
  id: 'function-documentation',
  analyzer: 'documentation',
  needs: SYMBOL_DOC_NEEDS,
  severity: 'high',
  message: META['function-documentation'].message,
  docs: META['function-documentation'].docs,
  thresholds: META['function-documentation'].thresholds,
  samples: META['function-documentation'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveConfig(ctx.thresholds);
    if (!cfg.requireFunctionDocs) return [];
    const out: Finding[] = [];
    for (const s of ctx.facts['file-symbols']) {
      if (s.kind !== 'function') continue;
      const f = s as FileFunctionSymbol;
      // A method whose type is declared in another file (Go) arrives as a
      // function symbol carrying its className; method-documentation owns it.
      if (f.className) continue;
      if (isExempt(f.file, cfg.exemptPatterns)) continue;
      if (f.isAnonymousOrCallback) continue;
      if (cfg.scope === 'public' && !f.isExported) continue;
      // `docsMinLines` floors *non-exported* functions only. The rule's question
      // is "is this function undocumented?", and the size floor answers the
      // neighbouring question "is this helper long enough to matter?" — that
      // answer belongs to internal helpers, never to the public API. An exported
      // function with no doc comment is flagged at any length (a 1-line exported
      // predicate is still part of the surface callers import); an unexported
      // function under the floor is an internal helper whose missing doc is below
      // the bar. The floor also remains in `tagEligibleItems`, where it gates the
      // param/return *tag* completeness check on functions that already carry a
      // substantive doc.
      if (!f.isExported && f.lineCount < cfg.docsMinLines) continue;
      if (isSubstantiveDoc(f.jsDoc || '')) continue;
      const reason = f.isExported
        ? `exported function '${f.name}' lacks a documentation comment`
        : `function '${f.name}' lacks a documentation comment`;
      out.push(finding({ ruleId: 'function-documentation', severity: 'high', message: reason, file: f.file, line: f.line, column: f.column, symbol: f.name }));
    }
    for (const d of misformedGoDocs(ctx.facts['go-declaration-docs'] ?? [], 'func', cfg)) {
      out.push(finding({
        ruleId: 'function-documentation', severity: 'high',
        message: `doc comment for exported function '${d.name}' should start with '${d.name}'`,
        file: d.file, line: d.line, column: d.column, symbol: d.name,
      }));
    }
    return out;
  },
};

// ── parameter-documentation ──────────────────────────────────────────────────

const parameterDocumentation: RuleDefinition<typeof DOC_TAG_NEEDS> = {
  id: 'parameter-documentation',
  analyzer: 'documentation',
  needs: DOC_TAG_NEEDS,
  severity: 'high',
  message: META['parameter-documentation'].message,
  docs: META['parameter-documentation'].docs,
  thresholds: META['parameter-documentation'].thresholds,
  samples: META['parameter-documentation'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveConfig(ctx.thresholds);
    const out: Finding[] = [];
    for (const item of tagEligibleItems(ctx.facts['file-symbols'], cfg)) {
      for (const param of checkParameterDocumentation(item.jsDoc, item.parameterNames)) {
        out.push(finding({
          ruleId: 'parameter-documentation',
          severity: 'high',
          message: `Function '${item.name}' missing documentation for parameter '${param}'`,
          file: item.file, line: item.line, column: item.column, symbol: item.name,
        }));
      }
    }
    return out;
  },
};

// ── return-documentation ─────────────────────────────────────────────────────

const returnDocumentation: RuleDefinition<typeof DOC_TAG_NEEDS> = {
  id: 'return-documentation',
  analyzer: 'documentation',
  needs: DOC_TAG_NEEDS,
  severity: 'high',
  message: META['return-documentation'].message,
  docs: META['return-documentation'].docs,
  thresholds: META['return-documentation'].thresholds,
  samples: META['return-documentation'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveConfig(ctx.thresholds);
    const out: Finding[] = [];
    for (const item of tagEligibleItems(ctx.facts['file-symbols'], cfg)) {
      if (!item.returnType || item.returnType === 'void') continue;
      if (hasReturnDocumentation(item.jsDoc)) continue;
      out.push(finding({
        ruleId: 'return-documentation',
        severity: 'high',
        message: `Function '${item.name}' missing return value documentation`,
        file: item.file, line: item.line, column: item.column, symbol: item.name,
      }));
    }
    return out;
  },
};

// ── class-documentation ──────────────────────────────────────────────────────

const classDocumentation: RuleDefinition<typeof SYMBOL_DOC_NEEDS> = {
  id: 'class-documentation',
  analyzer: 'documentation',
  needs: SYMBOL_DOC_NEEDS,
  severity: 'high',
  message: META['class-documentation'].message,
  docs: META['class-documentation'].docs,
  thresholds: META['class-documentation'].thresholds,
  samples: META['class-documentation'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveConfig(ctx.thresholds);
    if (!cfg.requireClassDocs) return [];
    const out: Finding[] = [];
    for (const s of ctx.facts['file-symbols']) {
      if (s.kind !== 'class') continue;
      const cls = s as FileClassSymbol;
      // Go types of every kind (struct, interface, named) are judged below from
      // the declaration fact, which carries go/doc's comment attachment.
      if (cls.file.endsWith('.go')) continue;
      if (isExempt(cls.file, cfg.exemptPatterns)) continue;
      if (cfg.scope === 'public' && !cls.isExported) continue;
      if (isSubstantiveDoc(cls.jsDoc || '')) continue;
      out.push(finding({
        ruleId: 'class-documentation',
        severity: 'high',
        message: `${declaredTypeNoun(cls.file)} '${cls.name}' lacks a documentation comment`,
        file: cls.file, line: cls.line, column: cls.column, symbol: cls.name,
      }));
    }
    for (const d of ctx.facts['go-declaration-docs'] ?? []) {
      if (d.kind !== 'type') continue;
      if (isExempt(d.file, cfg.exemptPatterns)) continue;
      if (cfg.scope === 'public' && !d.exported) continue;
      if (d.doc !== null && isSubstantiveDoc(d.doc)) continue;
      out.push(finding({
        ruleId: 'class-documentation',
        severity: 'high',
        message: `Type '${d.name}' lacks a documentation comment`,
        file: d.file, line: d.line, column: d.column, symbol: d.name,
      }));
    }
    for (const d of misformedGoDocs(ctx.facts['go-declaration-docs'] ?? [], 'type', cfg)) {
      out.push(finding({
        ruleId: 'class-documentation', severity: 'high',
        message: `doc comment for exported type '${d.name}' should start with '${d.name}' (an optional leading article is allowed)`,
        file: d.file, line: d.line, column: d.column, symbol: d.name,
      }));
    }
    return out;
  },
};

// ── value-documentation ──────────────────────────────────────────────────────

/** Exported values: TypeScript reads its exported non-function values; Go reads
 *  its var/const specs with go/doc's comment attachment. */
const VALUE_DOC_NEEDS = declareNeeds({
  typescript: { reads: ['exported-values'] },
  go: { reads: ['go-declaration-docs'] },
  lua: { unsupported: true },
});

/**
 * The exported Go var/const specs with no doc comment, as golint's `exported`
 * check reports them: a spec with neither its own comment nor its block's, and
 * in a parenthesized block with no comments at all, only the block's first
 * such spec.
 *
 * @param facts - The run's `go-declaration-docs` fact.
 * @param cfg - The documentation config (its exempt patterns apply).
 * @returns Each undocumented spec, with whether it stands in for its block.
 */
function undocumentedGoValues(
  facts: readonly GoDeclarationDocFact[],
  cfg: DocumentationConfig,
): Array<{ d: GoDeclarationDocFact; block: boolean }> {
  const specsPerBlock = new Map<string, number>();
  const blockKey = (d: GoDeclarationDocFact): string => `${d.file}\0${d.declLine}`;
  for (const d of facts) {
    if (d.kind === 'var' || d.kind === 'const') specsPerBlock.set(blockKey(d), (specsPerBlock.get(blockKey(d)) ?? 0) + 1);
  }
  const reportedBlocks = new Set<string>();
  const out: Array<{ d: GoDeclarationDocFact; block: boolean }> = [];
  for (const d of facts) {
    if ((d.kind !== 'var' && d.kind !== 'const') || !d.exported) continue;
    if (d.doc !== null && isSubstantiveDoc(d.doc)) continue;
    if (isExempt(d.file, cfg.exemptPatterns)) continue;
    // Several specs on one declaration line form a parenthesized block.
    const block = (specsPerBlock.get(blockKey(d)) ?? 0) > 1 || d.line !== d.declLine;
    if (block) {
      if (reportedBlocks.has(blockKey(d))) continue;
      reportedBlocks.add(blockKey(d));
    }
    out.push({ d, block });
  }
  return out;
}

const valueDocumentation: RuleDefinition<typeof VALUE_DOC_NEEDS> = {
  id: 'value-documentation',
  analyzer: 'documentation',
  needs: VALUE_DOC_NEEDS,
  severity: 'high',
  message: META['value-documentation'].message,
  docs: META['value-documentation'].docs,
  thresholds: META['value-documentation'].thresholds,
  samples: META['value-documentation'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveConfig(ctx.thresholds);
    const severity = 'high';
    const out: Finding[] = [];
    for (const v of ctx.facts['exported-values'] ?? []) {
      if (isExempt(v.file, cfg.exemptPatterns)) continue;
      if (isSubstantiveDoc(v.jsDoc || '')) continue;
      // The framework that loads the export by name documents what it means.
      if (v.frameworkDefined) continue;
      out.push(finding({
        ruleId: 'value-documentation', severity,
        message: `exported value '${v.name}' lacks a documentation comment`,
        file: v.file, line: v.line, column: v.column, symbol: v.name,
      }));
    }
    const docs = ctx.facts['go-declaration-docs'] ?? [];
    for (const { d, block } of undocumentedGoValues(docs, cfg)) {
      out.push(finding({
        ruleId: 'value-documentation', severity,
        message: `exported ${d.kind} '${d.name}' lacks a documentation comment${block ? ' (or a comment on its block)' : ''}`,
        file: d.file, line: d.line, column: d.column, symbol: d.name,
      }));
    }
    for (const kind of ['var', 'const'] as const) {
      // A parenthesized block with its own comment is not form-checked (golint).
      for (const d of misformedGoDocs(docs, kind, cfg).filter((x) => !x.groupDoc)) {
        out.push(finding({
          ruleId: 'value-documentation', severity,
          message: `doc comment for exported ${kind} '${d.name}' should start with '${d.name}'`,
          file: d.file, line: d.line, column: d.column, symbol: d.name,
        }));
      }
    }
    return out;
  },
};

// ── method-documentation ─────────────────────────────────────────────────────

const methodDocumentation: RuleDefinition<typeof SYMBOL_DOC_NEEDS> = {
  id: 'method-documentation',
  analyzer: 'documentation',
  needs: SYMBOL_DOC_NEEDS,
  severity: 'high',
  message: META['method-documentation'].message,
  docs: META['method-documentation'].docs,
  thresholds: META['method-documentation'].thresholds,
  samples: META['method-documentation'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveConfig(ctx.thresholds);
    // method-documentation is gated by requireFunctionDocs (matching the legacy
    // `checkClassMethodDocumentation`), not requireClassDocs.
    if (!cfg.requireFunctionDocs) return [];
    const out: Finding[] = [];
    for (const s of ctx.facts['file-symbols']) {
      if (s.kind !== 'class') continue;
      const cls = s as FileClassSymbol;
      if (isExempt(cls.file, cfg.exemptPatterns)) continue;
      if (cfg.scope === 'public' && !cls.isExported) continue;
      for (const m of cls.methods) {
        if (cfg.scope === 'public' && m.isNonPublic) continue;
        if (isSubstantiveDoc(m.jsDoc || '')) continue;
        out.push(finding({
          ruleId: 'method-documentation',
          severity: 'high',
          message: `public method '${cls.name}.${m.name}' lacks a documentation comment`,
          file: cls.file, line: m.line, column: m.column, symbol: `${cls.name}.${m.name}`,
        }));
      }
    }
    // Methods declared apart from their type (a Go method in a different file
    // from its struct) ride on no class symbol here; judge them the same way,
    // including the owner's visibility: a method on an unexported type is not
    // public API, wherever the type is declared.
    const ownerExported = new Map<string, boolean>();
    for (const s of ctx.facts['file-symbols']) {
      if (s.kind === 'class') ownerExported.set(`${dirname(s.file)}\0${s.name}`, (s as FileClassSymbol).isExported === true);
    }
    for (const s of ctx.facts['file-symbols']) {
      if (s.kind !== 'function') continue;
      const f = s as FileFunctionSymbol;
      if (!f.className) continue;
      if (isExempt(f.file, cfg.exemptPatterns)) continue;
      const owner = baseTypeName(f.className);
      if (cfg.scope === 'public') {
        if (!f.isExported) continue;
        // The owner's class symbol when the package declares one; otherwise
        // (a non-struct type such as `type Status int`) the Go rule: an
        // identifier is exported when it starts with an upper-case letter.
        const exported = ownerExported.get(`${dirname(f.file)}\0${owner}`) ?? /^\p{Lu}/u.test(owner);
        if (!exported) continue;
      }
      if (isSubstantiveDoc(f.jsDoc || '')) continue;
      out.push(finding({
        ruleId: 'method-documentation',
        severity: 'high',
        message: `public method '${owner}.${f.name}' lacks a documentation comment`,
        file: f.file, line: f.line, column: f.column, symbol: `${owner}.${f.name}`,
      }));
    }
    for (const d of misformedGoDocs(ctx.facts['go-declaration-docs'] ?? [], 'method', cfg)) {
      out.push(finding({
        ruleId: 'method-documentation', severity: 'high',
        message: `doc comment for exported method '${d.receiver}.${d.name}' should start with '${d.name}'`,
        file: d.file, line: d.line, column: d.column, symbol: `${d.receiver}.${d.name}`,
      }));
    }
    return out;
  },
};

/** The five documentation rules this slice migrates, in registry order. */
export const documentationRules = [
  functionDocumentation,
  parameterDocumentation,
  returnDocumentation,
  classDocumentation,
  methodDocumentation,
  valueDocumentation,
] as const;
