/**
 * The answer to a directory `index sync`, shared by the CLI and the MCP tool.
 */

/** What `CodeIndexDB.deepSync` returns. */
export interface DeepSyncResult {
  syncedFiles: number;
  addedFunctions: number;
  updatedFunctions: number;
  removedFunctions: number;
  errors: Array<{ file: string; error: string }>;
}

/**
 * Report a directory sync. A file that failed to parse left its functions out
 * of the index, so a sync with errors is not a success: `success` is false and
 * the message counts the failures, where it used to say "Synced N files" over
 * an index missing every file that failed.
 * @param result - The deep sync's counts and per-file errors.
 * @param path - The synced directory, when the caller named one.
 * @returns The report, with `success`, the counts, the errors and a message.
 */
export function deepSyncReport(result: DeepSyncResult, path?: string) {
  const failed = result.errors.length;
  const counts = `${result.addedFunctions} added, ${result.updatedFunctions} updated, ${result.removedFunctions} removed`;
  return {
    mode: 'sync' as const,
    success: failed === 0,
    ...(path !== undefined && { path }),
    syncedFiles: result.syncedFiles,
    addedFunctions: result.addedFunctions,
    updatedFunctions: result.updatedFunctions,
    removedFunctions: result.removedFunctions,
    errors: result.errors,
    message: failed === 0
      ? `Synced ${result.syncedFiles} files: ${counts}`
      : `${failed} file${failed === 1 ? '' : 's'} failed to sync and ${failed === 1 ? 'is' : 'are'} missing from the index (see errors; first: ${result.errors[0].error}). Synced ${result.syncedFiles} files: ${counts}`,
  };
}
