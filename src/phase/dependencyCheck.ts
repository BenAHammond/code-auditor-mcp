/**
 * The undeclared-package check across languages: each import is judged by its
 * own language's judge from the language-support registry.
 */

import { perLanguageId } from './languageSupport.js';
import type { PackageImport } from '../facts/imports.js';

/**
 * Judges package imports against their manifests, through each importing
 * language's own judge. Which manifest governs is the language's convention.
 */
export class DependencyJudge {
  private readonly judgeFor = perLanguageId((support) => support.dependencies());

  /**
   * The package an import names that its manifest does not declare, or null.
   * @param file - The importing file's absolute path.
   * @param imp - The import, with the language it was read in.
   * @param projectRoot - The audited root, for naming the manifest relative to it.
   * @returns The undeclared package and its manifest, else null.
   */
  undeclared(file: string, imp: PackageImport & { language: string }, projectRoot: string): { name: string; manifest: string | null } | null {
    return this.judgeFor(imp.language).undeclared(file, imp, projectRoot);
  }
}
