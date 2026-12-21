/**
 * The `exported-values` producer: the language reader's exported values
 * (readers/exportedValues.ts), each marked with whether a framework defines
 * it, which needs the project's package.json.
 */

import type { AstFile } from './types.js';
import type { ExportedValueFact } from '../facts/documentation.js';
import { isFrameworkDefinedExport } from './frameworkExports.js';
import { readExportedValues } from '../languages/readers/exportedValues.js';

/**
 * The exported non-function values of one file, each marked with whether the
 * project's framework defines that export (read from its package.json).
 *
 * @param file - The parsed file.
 * @returns One fact per exported value name; empty when the adapter has no
 *   such reading.
 */
export function extractExportedValueFacts(file: AstFile): ExportedValueFact[] {
  return readExportedValues(file).map((v) => ({
    file: v.file,
    name: v.name,
    line: v.line,
    column: v.column,
    jsDoc: v.jsDoc,
    frameworkDefined: isFrameworkDefinedExport(file.file, v.name),
  }));
}
