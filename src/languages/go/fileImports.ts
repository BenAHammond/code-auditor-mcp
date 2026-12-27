/**
 * Go half of the `file-imports` fact: the import specs (package paths) come
 * from the Go import extractor the `imports` fact uses, `hasExports` is
 * whether any top-level name is capitalised, and a `package main` file is a
 * program entry. Go has no dynamic import.
 */
import type { ReaderFile } from '../readerFile.js';
import type { AST } from '../types.js';
import type { FileImportsFact } from '../../facts/imports.js';
import { readGoEntities } from './entities.js';
import { extractGoImports } from './imports.js';
import { goPackageClause } from './packageClause.js';

/**
 * A Go file's imports fact.
 * @param ast - The parsed file.
 * @param filePath - The file's path.
 * @param sourceCode - The file's source text.
 * @returns The fact.
 */
export function goFileImports(ast: AST, filePath: string, sourceCode: string): FileImportsFact {
  const fact: FileImportsFact = {
    file: filePath,
    imports: [...new Set(extractGoImports({ file: filePath, source: sourceCode, ast } as ReaderFile).map((i) => i.source))],
    hasExports: readGoEntities(ast, filePath, sourceCode).some((e) => e.visibility === 'public'),
    unresolvedDynamicImports: [],
  };
  if (goPackageClause(ast.root, sourceCode)?.name === 'main') fact.programEntry = true;
  return fact;
}
