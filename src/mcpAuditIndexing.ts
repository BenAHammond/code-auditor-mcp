/**
 * The two steps every MCP audit path runs after the audit itself: syncing the
 * functions it found into the project's code index, then building the
 * paginated code map from that index. One implementation, so the inline
 * `audit` tool, `audit.health`, background audit jobs and auto-indexing agree
 * on how a sync is written and what a code map contains.
 */
import type { AuditResult, FunctionMetadata } from './types.js';
import type { CodeIndexDB } from './codeIndexDB.js';
import { CodeMapGenerator } from './services/CodeMapGenerator.js';
import { errorMessage } from './utils/errorMessage.js';

/** What a function sync did, or why it failed. */
export type FunctionIndexingResult =
  | {
      success: true;
      registered: number;
      failed: 0;
      syncStats: { added: number; updated: number; removed: number };
    }
  | { success: false; error: string };

/** The code map's summary for an MCP response, or why it could not be built. */
export type AuditCodeMapResult =
  | {
      success: true;
      mapId: string;
      summary: unknown;
      quickPreview: unknown;
      sections: unknown;
      documentationCoverage: unknown;
    }
  | { success: false; error: string };

/**
 * Make the project's code index match the functions an audit found, in one
 * write transaction.
 *
 * @param db - The audited project's code index.
 * @param auditResult - The completed audit.
 * @returns The sync counts, the failure, or null when the audit collected no functions.
 */
export async function indexAuditFunctions(db: CodeIndexDB, auditResult: AuditResult): Promise<FunctionIndexingResult | null> {
  const map = auditResult.metadata.fileToFunctionsMap;
  if (!map) return null;
  try {
    const entries = Object.entries(map).map(([filePath, functions]) => ({
      filePath,
      currentFunctions: functions as FunctionMetadata[],
    }));
    const syncStats = await db.syncFileIndexBatch(entries);
    return { success: true, registered: syncStats.added + syncStats.updated, failed: 0, syncStats };
  } catch (error) {
    return { success: false, error: `Function indexing failed: ${errorMessage(error)}` };
  }
}

/**
 * Build the paginated code map of a project from its code index.
 *
 * @param projectRoot - The audited project.
 * @param auditResult - The completed audit (its file list decides whether docs are included).
 * @returns The map's summary, or the failure.
 */
export async function auditCodeMap(projectRoot: string, auditResult: AuditResult): Promise<AuditCodeMapResult> {
  try {
    const files = Object.keys(auditResult.metadata.fileToFunctionsMap || {});
    const paginated = await new CodeMapGenerator().generatePaginatedCodeMap(projectRoot, {
      includeComplexity: true,
      includeDocumentation: files.length > 0,
      includeDependencies: true,
      includeUsage: false,
      groupByDirectory: true,
      maxDepth: 10,
      showUnusedImports: true,
      minComplexity: 7,
    });
    return {
      success: true,
      mapId: paginated.mapId,
      summary: paginated.summary,
      quickPreview: paginated.quickPreview,
      sections: paginated.summary.sectionsAvailable,
      documentationCoverage: paginated.summary.stats.documentationCoverage,
    };
  } catch (error) {
    return { success: false, error: `Code map generation failed: ${errorMessage(error)}` };
  }
}
