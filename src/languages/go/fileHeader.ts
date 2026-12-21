/**
 * The Go `file-header` reader. Go documents a package, not a file: one
 * `// Package name …` comment directly above the package clause, in any of the
 * package's files, documents the package (go/doc, revive's default
 * `package-comments`), so it is expected by default. A `_test.go` file is not
 * part of the package go/doc documents.
 */

import { basename, dirname } from 'node:path';
import type { FileHeaderFact } from '../../facts/documentation.js';
import { leadingComment, type HeaderSource } from '../leadingComment.js';

/** A Go package comment: `// Package name …` (or `/* Package name …`). */
const GO_PACKAGE_COMMENT = /^(?:\/\/|\/\*)\s*Package\s+\w+/;

/**
 * One file's header fact.
 *
 * @param file - The parsed Go file.
 * @returns The file's header, documenting its package (directory).
 */
export function readGoFileHeader(file: HeaderSource): FileHeaderFact[] {
  const headerDoc = leadingComment(file);
  const dir = dirname(file.file);
  const name = basename(dir);
  return [{
    file: file.file,
    headerDoc,
    unitKind: 'package',
    unit: dir,
    unitName: name,
    documentsUnit: headerDoc !== null && GO_PACKAGE_COMMENT.test(headerDoc),
    inUnit: !file.file.endsWith('_test.go'),
    expectedByDefault: true,
    remedy: `// Package ${name} …`,
  }];
}
