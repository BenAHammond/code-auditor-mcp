/**
 * The analyzer settings an MCP audit runs with: what `config set` stored for
 * the audited project (and globally), under the call's own `analyzerConfigs`.
 */
import { CodeIndexDB } from '../codeIndexDB.js';
import type { AuditRunnerOptions } from '../types.js';
import { mergeAnalyzerConfigs } from '../config/analyzerConfigLayers.js';
import { assertCallAnalyzerConfigs } from '../config/configLoader.js';

/**
 * Open the audited project's index and read the settings stored for it.
 * @param projectRoot - The audited project's root.
 * @param args - The tool call's arguments; their `analyzerConfigs` win over stored ones.
 * @returns The audit options carrying those settings: stored and call configs, and the stored rationales.
 * @throws When the call's `analyzerConfigs` name an unknown analyzer or key.
 */
export async function storedAuditSettings(
  projectRoot: string,
  args: { analyzerConfigs?: unknown },
): Promise<Pick<AuditRunnerOptions, 'analyzerConfigs' | 'rationales'>> {
  assertCallAnalyzerConfigs(args.analyzerConfigs);
  const db = CodeIndexDB.getInstance(undefined, projectRoot);
  await db.initialize();
  const analyzerConfigs = mergeAnalyzerConfigs(
    await db.analyzerConfig.getAllAnalyzerConfigs(projectRoot),
    args.analyzerConfigs as Record<string, unknown> | undefined,
  );
  const rationales = await db.analyzerConfig.getAllRationales(projectRoot);
  return {
    ...(analyzerConfigs && Object.keys(analyzerConfigs).length > 0 && { analyzerConfigs }),
    ...(Object.keys(rationales).length > 0 && { rationales }),
  };
}
