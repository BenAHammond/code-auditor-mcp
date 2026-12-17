/**
 * The `exported-values` producer: each value a TypeScript/JavaScript module
 * exports under its own name that is not a function, with its JSDoc, as the
 * language adapter reports it (`extractExportedValues`).
 */

import type { AstFile, ExportedValueFact } from './types.js';
import { isFrameworkDefinedExport } from './frameworkExports.js';

/**
 * The exported non-function values of one file.
 *
 * @param file - The parsed file.
 * @returns One fact per exported value name; empty when the adapter has no
 *   such reading.
 */
export function extractExportedValueFacts(file: AstFile): ExportedValueFact[] {
  const values = file.adapter.extractExportedValues?.(file.ast) ?? [];
  return values.map((v) => ({
    file: file.file,
    name: v.name,
    line: v.location.start.line,
    column: v.location.start.column,
    jsDoc: v.doc,
    frameworkDefined: isFrameworkDefinedExport(file.file, v.name),
  }));
}
