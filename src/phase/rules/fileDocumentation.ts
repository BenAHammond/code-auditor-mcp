/**
 * Spec 68 §3.2 — the `file-documentation` rule, migrated to `analyze(ctx)`.
 *
 * This is the one documentation rule that is file-level, not symbol-level: it
 * checks for a leading *file header* comment (`@fileoverview` / `@file` /
 * `@module` / `@overview` / `@purpose`), which `file-symbols` cannot carry
 * (that fact is one element per symbol, not per file). It reads the
 * `file-header` fact instead — one element per file, carrying the leading
 * comment's trimmed text (or `null`) — and re-applies the classification the
 * legacy `checkFileHeader` did, so the tree died with the file and the rule is
 * pure text comparison over plain data.
 *
 * The three skip layers are reproduced exactly as the legacy `analyzeAST` +
 * `checkFileHeader` applied them, in order: the `exemptPatterns` name-based
 * skip (`.d.ts`/`.tsx`/`mock`/`fixture`/…), then the
 * `headerSkipGlobs` glob skip (index files, migrations, pages, configs, …),
 * then the per-language gate (`headerCheckFor`: an explicit `fileHeaders`, or
 * the deprecated `requireFileDocs`, decides for every language; unset, Go
 * package comments are checked and TypeScript headers are not). Only after all
 * three pass does a header
 * that is absent or lacks a header marker fire.
 *
 * The finding message is the legacy `checkFileHeader` text re-homed verbatim
 * (not the registry's `message` field, which the other slices keep as the
 * `RuleDefinition.message` metadata); the parity pin is on
 * `(file, line, column, rule, severity)`, and this keeps the full-pipeline
 * output byte-identical to the legacy visitor.
 */

import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, FileHeaderFact, ThresholdValues } from '../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { matchesAnyGlob } from '../../utils/globMatch.js';
import { basename, dirname } from 'node:path';

/** The shared declaration for this rule. */
const FILE_DOCUMENTATION_NEEDS = declareNeeds({
  typescript: { reads: ['file-header'] },
  go: { reads: ['file-header'] },
  lua: { unsupported: true },
});
type FileDocumentationNeeds = typeof FILE_DOCUMENTATION_NEEDS;

const META = RULE_REGISTRY;

// ── Config surface (the subset of DocumentationAnalyzerConfig the rule reads) ─

interface FileDocConfig {
  fileHeaders?: boolean;
  requireFileDocs?: boolean;
  headerSkipGlobs?: string[];
  exemptPatterns: string[];
}

/**
 * The defaults re-declared from `DEFAULT_DOCUMENTATION_CONFIG`
 * (UniversalDocumentationAnalyzer.ts), the same merge the legacy analyzer did
 * before `checkFileHeader`. `headerSkipGlobs` matches the analyzer's
 * `HEADER_SKIP_GLOBS_DEFAULT`; `exemptPatterns` matches its `exemptPatterns`
 * list verbatim (the `.tsx$`/`.jsx$` entries are why a TSX file is skipped
 * before the header check is ever reached).
 */
const FILE_DOC_DEFAULTS: FileDocConfig = {
  // `fileHeaders` (and its legacy alias `requireFileDocs`) has no default: unset
  // means each language's own convention (see `headerCheckFor`).
  headerSkipGlobs: [
    '**/index.{ts,tsx,js}',
    '**/migrations/**',
    '**/pages/**',
    '**/api/**',
    '**/routes/**',
    '**/*.config.*',
    '**/*.d.ts',
  ],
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

/** Merge the (default-merged) thresholds onto the file-doc defaults. */
function resolveConfig(t: ThresholdValues): FileDocConfig {
  return { ...FILE_DOC_DEFAULTS, ...(t as Record<string, unknown>) } as FileDocConfig;
}

// ── Spec-49 file-header substance (re-homed from UniversalDocumentationAnalyzer) ─

/** File-header markers — the signal that a leading comment documents the file's purpose. */
const FILE_HEADER_PATTERN = /@(fileoverview|file|module|module-desc|overview|purpose)\b/i;

/** True when the leading comment carries a file-header marker. */
function isFileHeaderDoc(doc: string): boolean {
  return FILE_HEADER_PATTERN.test(doc);
}

/**
 * Whether a language's file/package documentation is checked. An explicit
 * `fileHeaders` (or the legacy `requireFileDocs`) decides for every language.
 * Unset, each language follows its own convention: a Go package comment is
 * standard (go/doc, revive's default `package-comments`), so Go is checked; an
 * `@fileoverview` header is not a TypeScript convention, so TypeScript is not.
 */
function headerCheckFor(language: 'go' | 'typescript', cfg: FileDocConfig): boolean {
  const explicit = cfg.fileHeaders ?? cfg.requireFileDocs;
  if (typeof explicit === 'boolean') return explicit;
  return language === 'go';
}

/** True when a file path matches any exempt regex pattern (case-insensitive). */
function isExempt(name: string, patterns: string[]): boolean {
  return patterns.some((pattern) => {
    const regex = new RegExp(pattern, 'i');
    return regex.test(name);
  });
}

// ── The rule ─────────────────────────────────────────────────────────────────

const fileDocumentation: RuleDefinition<FileDocumentationNeeds> = {
  id: 'file-documentation',
  analyzer: 'documentation',
  needs: FILE_DOCUMENTATION_NEEDS,
  severity: 'high',
  message: META['file-documentation'].message,
  docs: META['file-documentation'].docs,
  thresholds: META['file-documentation'].thresholds,
  samples: META['file-documentation'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveConfig(ctx.thresholds);
    const checkGo = headerCheckFor('go', cfg);
    const checkTs = headerCheckFor('typescript', cfg);
    if (!checkGo && !checkTs) return [];

    const skipGlobs = cfg.headerSkipGlobs ?? FILE_DOC_DEFAULTS.headerSkipGlobs!;
    const out: Finding[] = [];

    const judged = ctx.facts['file-header'].filter(
      (fact) => !isExempt(fact.file, cfg.exemptPatterns) && !matchesAnyGlob(fact.file, skipGlobs),
    );
    if (checkGo) out.push(...undocumentedGoPackages(judged.filter((f) => f.file.endsWith('.go'))));
    for (const fact of judged) {
      if (fact.file.endsWith('.go') || !checkTs) continue;
      if (!fact.headerDoc || !isFileHeaderDoc(fact.headerDoc)) {
        out.push({
          ruleId: 'file-documentation',
          severity: 'high',
          message: 'File lacks a leading documentation comment',
          file: fact.file,
          line: 1,
          column: 1,
          // §7 — file-level finding; the file is the symbol that located it.
          symbol: fact.file,
        });
      }
    }
    return out;
  },
};

/** A Go package comment: `// Package name …` (or `/* Package name …`) directly
 *  above the package clause. The header text keeps its comment marker. */
const GO_PACKAGE_COMMENT = /^(?:\/\/|\/\*)\s*Package\s+\w+/;

/**
 * Go documents a package, not a file: one `// Package name …` comment in any of
 * the package's files is the convention (godoc, revive `package-comments`).
 * So a Go package (directory) with no such comment is reported once, at its
 * first non-test file; a package that has one is documented in every file.
 */
function undocumentedGoPackages(facts: readonly FileHeaderFact[]): Finding[] {
  const byPackage = new Map<string, FileHeaderFact[]>();
  for (const fact of facts) {
    if (fact.file.endsWith('_test.go')) continue;
    const dir = dirname(fact.file);
    byPackage.set(dir, [...(byPackage.get(dir) ?? []), fact]);
  }
  const out: Finding[] = [];
  for (const [dir, files] of byPackage) {
    if (files.some((f) => f.headerDoc !== null && GO_PACKAGE_COMMENT.test(f.headerDoc))) continue;
    const anchor = [...files].sort((a, b) => a.file.localeCompare(b.file))[0];
    const name = basename(dir);
    out.push({
      ruleId: 'file-documentation',
      severity: 'high',
      message: `Package '${name}' has no package comment (// Package ${name} …) in any of its files`,
      file: anchor.file,
      line: 1,
      column: 1,
      symbol: dir,
    });
  }
  return out;
}

/** The one file-level documentation rule, in registry order. */
export const fileDocumentationRules: readonly RuleDefinition<FileDocumentationNeeds>[] = [
  fileDocumentation,
];
