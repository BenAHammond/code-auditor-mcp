/**
 * The Go `file-header` reader. Go documents a package, not a file: one
 * `// Package name …` comment directly above the package clause, in any of the
 * package's files, documents the package (go/doc, revive's default
 * `package-comments`), so it is expected by default. A `_test.go` file is not
 * part of the package go/doc documents.
 */

import { isGoTestFile } from './goFiles.js';
import { basename, dirname } from 'node:path';
import type { FileHeaderFact } from '../../facts/documentation.js';
import { leadingComment, type HeaderSource } from '../leadingComment.js';

/** A Go package comment: `// Package name …` (or `/* Package name …`). */
const GO_PACKAGE_COMMENT = /^(?:\/\/|\/\*)\s*Package\s+\w+/;

/** A line that is, or ends, a comment. */
const COMMENT_LINE = /^\s*(?:\/\/|.*\*\/\s*$)/;

/**
 * The package clause's name and whether a comment sits on the line directly
 * above it (go/doc attaches only an adjacent comment).
 *
 * @param file - The parsed Go file.
 * @returns The clause's name and adjacency, or null when the file has no clause.
 */
function packageClause(file: HeaderSource): { name: string; commented: boolean } | null {
  const clause = file.ast.root.children?.find((c) => c.type === 'package_clause');
  if (!clause) return null;
  const name = (file.adapter.getNodeText(clause, file.source) ?? '').replace(/^package\s+/, '').trim();
  const above = file.source.split('\n')[clause.location.start.line - 2] ?? '';
  return { name, commented: COMMENT_LINE.test(above) };
}

/**
 * One file's header fact.
 *
 * A command (`package main`) is documented as a program: any comment directly
 * above its package clause documents it (go.dev/doc/comment, "Commands"), and
 * messages name it by its directory, never as a package of that name.
 *
 * @param file - The parsed Go file.
 * @returns The file's header, documenting its package (directory).
 */
export function readGoFileHeader(file: HeaderSource): FileHeaderFact[] {
  const headerDoc = leadingComment(file);
  const dir = dirname(file.file);
  const name = basename(dir);
  const clause = packageClause(file);
  const base = {
    file: file.file,
    headerDoc,
    unitKind: 'package' as const,
    unit: dir,
    unitName: name,
    inUnit: !isGoTestFile(file.file),
    expectedByDefault: true,
  };
  if (clause?.name === 'main') {
    const program = name.charAt(0).toUpperCase() + name.slice(1);
    return [{
      ...base,
      documentsUnit: clause.commented,
      unitLabel: `Command '${name}' (package main)`,
      remedy: `a comment directly above \`package main\` saying what the program does, e.g. // ${program} …`,
    }];
  }
  return [{
    ...base,
    documentsUnit: headerDoc !== null && GO_PACKAGE_COMMENT.test(headerDoc),
    remedy: `// Package ${name} …`,
  }];
}
