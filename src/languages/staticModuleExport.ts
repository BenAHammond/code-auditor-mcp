/**
 * Read a config file's module export as a static value through the language
 * that owns its extension, never executing it.
 */
import { LanguageRegistry } from './LanguageRegistry.js';
import type { StaticExtractResult } from './languageSupportTypes.js';

/**
 * The config module's export as a literal value.
 * @param filePath - The config file.
 * @param sourceText - Its text.
 * @returns The value, or `parse-error` when no registered language reads the file as a module.
 */
export function readStaticModuleExport(filePath: string, sourceText: string): StaticExtractResult {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(filePath);
  return adapter?.staticModuleExport?.(filePath, sourceText) ?? { resolved: false, reason: 'parse-error' };
}
