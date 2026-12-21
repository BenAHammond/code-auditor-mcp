/**
 * Each value a TypeScript/JavaScript module exports under its own name that is
 * not a function, with its JSDoc, as the language adapter reports it
 * (`extractExportedValues`). Whether a framework defines the export is a
 * project question (it reads package.json), so the producer adds it.
 */

import type { ReaderFile } from '../readerFile.js';
import type { ExportedValueFact } from '../../facts/documentation.js';
import { lineCommentAbove } from '../lineCommentAbove.js';

/** An exported value as read from the file, before the framework lookup. */
export type ExportedValueReading = Omit<ExportedValueFact, 'frameworkDefined'>;

/**
 * The exported non-function values of one file.
 *
 * @param file - The parsed file.
 * @returns One reading per exported value name; empty when the adapter has no
 *   such reading.
 */
export function readExportedValues(file: ReaderFile): ExportedValueReading[] {
  const values = file.adapter.extractExportedValues?.(file.ast) ?? [];
  return values.map((v) => ({
    file: file.file,
    name: v.name,
    line: v.location.start.line,
    column: v.location.start.column,
    jsDoc: v.doc,
    ...(v.doc ? {} : lineCommentAbove(file.source, v.location.start.line)),
    ...(v.sharedDocOn ? { sharedDocOn: v.sharedDocOn } : {}),
  }));
}
