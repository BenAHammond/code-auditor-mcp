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
 * then the per-language gate (an explicit `fileHeaders`, or the deprecated
 * `requireFileDocs`, decides for every language; unset, each reader's
 * `expectedByDefault` decides: Go package comments yes, TypeScript headers no).
 * The judgment itself is `undocumentedUnits` in src/core/fileDocumentation.ts.
 * Only after all three pass does a header that is absent or lacks a header
 * marker fire.
 *
 * The finding message is the rule's own text, not the registry's `message`
 * field (which stays `RuleDefinition.message` metadata).
 */

import { declareNeeds } from '../languageCoverage.js';
import type { RuleDefinition, Finding, ThresholdValues } from '../types.js';
import { registryFields } from '../../analyzers/ruleRegistry.js';
import { matchesAnyGlob } from '../../utils/globMatch.js';
import { undocumentedUnits } from '../../core/fileDocumentation.js';
import { isExempt } from '../../core/documentation.js';
import { pathBelow } from '../../core/paths.js';
import { DEFAULT_DOCUMENTATION_CONFIG } from '../../config/defaults.js';

/** The shared declaration for this rule. */
const FILE_DOCUMENTATION_NEEDS = declareNeeds({
  typescript: { reads: ['file-header'] },
  go: { reads: ['file-header'] },
});
type FileDocumentationNeeds = typeof FILE_DOCUMENTATION_NEEDS;

// ── Config surface (the subset of DocumentationAnalyzerConfig the rule reads) ─

interface FileDocConfig {
  fileHeaders?: boolean;
  requireFileDocs?: boolean;
  headerSkipGlobs?: string[];
  exemptPatterns: string[];
}

/** The file-header rule's defaults, from the shared documentation defaults. */
const FILE_DOC_DEFAULTS: FileDocConfig = {
  // `fileHeaders` (and its legacy alias `requireFileDocs`) has no default: unset
  // means each language's own convention (each reader's `expectedByDefault`).
  headerSkipGlobs: [...DEFAULT_DOCUMENTATION_CONFIG.headerSkipGlobs],
  exemptPatterns: [...DEFAULT_DOCUMENTATION_CONFIG.exemptPatterns],
};

/** Merge the (default-merged) thresholds onto the file-doc defaults. */
function resolveConfig(t: ThresholdValues): FileDocConfig {
  return { ...FILE_DOC_DEFAULTS, ...(t as Record<string, unknown>) } as FileDocConfig;
}

/** The project's explicit choice: `fileHeaders`, or the legacy `requireFileDocs`;
 *  undefined follows each language's convention (the reader's `expectedByDefault`). */
function explicitHeaderChoice(cfg: FileDocConfig): boolean | undefined {
  const explicit = cfg.fileHeaders ?? cfg.requireFileDocs;
  return typeof explicit === 'boolean' ? explicit : undefined;
}

// ── The rule ─────────────────────────────────────────────────────────────────

const fileDocumentation: RuleDefinition<FileDocumentationNeeds> = {
  id: 'file-documentation',
  analyzer: 'documentation',
  needs: FILE_DOCUMENTATION_NEEDS,
  severity: 'high',
  ...registryFields('file-documentation'),
  analyze(ctx): Finding[] {
    const cfg = resolveConfig(ctx.thresholds);
    const skipGlobs = cfg.headerSkipGlobs ?? FILE_DOC_DEFAULTS.headerSkipGlobs!;
    const judged = ctx.facts['file-header'].filter(
      (fact) => !isExempt(fact.file, cfg.exemptPatterns, ctx.projectRoot)
        && !matchesAnyGlob(pathBelow(ctx.projectRoot, fact.file), skipGlobs),
    );
    return undocumentedUnits(judged, explicitHeaderChoice(cfg)).map((u) => ({
      ruleId: 'file-documentation',
      severity: 'high',
      message: u.message,
      suggestion: u.suggestion,
      file: u.file,
      line: 1,
      column: 1,
      symbol: u.symbol,
    }));
  },
};

/** The one file-level documentation rule, in registry order. */
export const fileDocumentationRules: readonly RuleDefinition<FileDocumentationNeeds>[] = [
  fileDocumentation,
];
