/**
 * TypeScript/JavaScript library bindings: the names a file binds from a package
 * specifier. A relative path or an alias (`@/lib/db`, a tsconfig `paths` entry)
 * is the project's own code, not a package.
 */
import path from 'node:path';
import type { AST, LanguageAdapter } from '../types.js';
import { isPackageSpecifier } from './moduleSpecifier.js';
import { nearestTsconfigAliases, isTsconfigPathsAlias } from '../../graph/importClassification.js';

/**
 * The names `file` binds to an imported package.
 *
 * @param file - The file's path (its tsconfig decides which bare specifiers are aliases).
 * @param ast - The file's parse.
 * @param adapter - The file's adapter.
 * @returns Every binding from a package import.
 */
export function tsLibraryBindings(file: string, ast: AST, adapter: LanguageAdapter): ReadonlySet<string> {
  const names = new Set<string>();
  const aliases = nearestTsconfigAliases(path.dirname(file));
  for (const imp of adapter.extractImports(ast)) {
    // A tsconfig `paths` alias can be a valid package name (`components/store`);
    // the project's tsconfig, not the name's shape, says it is project code.
    if (!isPackageSpecifier(imp.source) || isTsconfigPathsAlias(imp.source, aliases)) continue;
    for (const s of imp.specifiers) names.add(s.alias ?? s.name);
  }
  return names;
}
