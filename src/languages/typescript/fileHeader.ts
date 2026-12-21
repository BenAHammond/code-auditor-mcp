/**
 * The TypeScript/JavaScript `file-header` reader. A file documents itself with
 * a leading comment carrying a file-header marker (`@fileoverview`, `@file`,
 * `@module`, `@overview`, `@purpose`); a license block without one does not.
 * The convention is optional, so it is not expected unless a project asks.
 */

import type { FileHeaderFact } from '../../facts/documentation.js';
import { leadingComment, type HeaderSource } from '../leadingComment.js';

/** File-header markers: the signal that a leading comment documents the file. */
const FILE_HEADER_PATTERN = /@(fileoverview|file|module|module-desc|overview|purpose)\b/i;

/**
 * One file's header fact.
 *
 * @param file - The parsed TypeScript/JavaScript file.
 * @returns The file's header, documenting the file itself.
 */
export function readTypeScriptFileHeader(file: HeaderSource): FileHeaderFact[] {
  const headerDoc = leadingComment(file);
  return [{
    file: file.file,
    headerDoc,
    unitKind: 'file',
    unit: file.file,
    unitName: file.file,
    documentsUnit: headerDoc !== null && FILE_HEADER_PATTERN.test(headerDoc),
    inUnit: true,
    expectedByDefault: false,
  }];
}
