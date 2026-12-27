/**
 * CLI harness: discover + extract functions + sync to index without MCP stdio.
 * Usage: node dist/mcp-index.js --auto-index /path/to/project
 */
import path from 'node:path';
import { createAuditRunner } from './auditRunner.js';
import { CodeIndexDB } from './codeIndexDB.js';
import { logMcpInfo } from './mcpDiagnostics.js';
import { dataDirEnv } from './dataPaths.js';
import { indexAuditFunctions } from './mcpAuditIndexing.js';

/**
 * Discover, extract, and sync functions for a project into the code index.
 * @param projectPath - The project root to index.
 * @returns A promise that resolves once the index sync completes.
 */
export async function runAutoIndex(projectPath: string): Promise<void> {
  const root = path.resolve(projectPath);
  logMcpInfo('auto-index', 'start', {
    projectPath: root,
    cwd: process.cwd(),
    dataDir: dataDirEnv() ?? '(default: user-level OS cache)'
  });

  const db = CodeIndexDB.getInstance(undefined, root);
  await db.initialize();
  logMcpInfo('auto-index', 'database ready', {});

  const runner = createAuditRunner({
    projectRoot: root,
    indexOnly: true,
    indexFunctions: true,
    minSeverity: 'high',
    verbose: false,
    progressCallback: (p) => {
      if (
        p.phase === 'function-indexing' &&
        typeof p.current === 'number' &&
        typeof p.total === 'number' &&
        p.total > 0 &&
        p.current % 50 !== 0 &&
        p.current !== p.total
      ) {
        return;
      }
      logMcpInfo('auto-index', 'runner progress', {
        phase: p.phase,
        message: p.message,
        analyzer: p.analyzer,
        current: p.current,
        total: p.total
      });
    }
  });

  const auditResult = await runner.run();
  const map = auditResult.metadata.fileToFunctionsMap;
  if (!map || Object.keys(map).length === 0) {
    logMcpInfo('auto-index', 'no files to sync (empty fileToFunctionsMap)', {
      filesAnalyzed: auditResult.metadata.filesAnalyzed
    });
    return;
  }

  logMcpInfo('auto-index', 'syncing files to index', { fileCount: Object.keys(map).length });
  const indexing = await indexAuditFunctions(db, auditResult);
  if (!indexing?.success) throw new Error(indexing?.error ?? 'Function indexing produced no result');
  const { syncStats } = indexing;

  logMcpInfo('auto-index', 'done', {
    ...syncStats,
    durationMs: auditResult.metadata.auditDuration
  });
}
