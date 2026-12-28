/**
 * Calls to an API its own declaration marks deprecated — the training-data API
 * an agent reaches for after it was superseded (`ioutil.ReadFile`).
 *
 * The authorities: typescript-eslint `no-deprecated` (a JSDoc `@deprecated`
 * tag on the resolved declaration) and staticcheck SA1019 (a Go `Deprecated:`
 * doc paragraph). The Go standard library's deprecations are generated from the
 * toolchain's own source (`scripts/generate-go-stdlib-deprecated.mjs`); in-repo
 * declarations are read from the imported module's source, so an audit of only
 * the changed caller still sees the unchanged declaration. A call inside the
 * declaring file or package is not judged (SA1019 exempts same-package uses).
 */
import * as path from 'path';
import type { ImportedCall } from '../../facts/calls.js';
import type { DeprecationNotes } from '../languageSupportTypes.js';
import { readText } from '../readText.js';
import { TS_EXTENSIONS } from './moduleSpecifier.js';


/** TypeScript/JavaScript: the JSDoc deprecation tag on the declaring module's exports, caching each module. */
export class TsDeprecationNotes implements DeprecationNotes {
  private readonly tsNotes = new Map<string, Map<string, string> | null>();

  /**
   * The deprecation note of the declaration an imported call resolves to.
   * @param file - The calling file's absolute path.
   * @param call - The imported call.
   * @returns The note (possibly empty), or null when the declaration is not deprecated.
   */
  noteFor(file: string, call: ImportedCall): string | null {
    const base = path.resolve(path.dirname(file), call.specifier.replace(/\.(m?js|jsx)$/, ''));
    for (const ext of TS_EXTENSIONS) {
      const target = base + ext;
      if (target === file) return null;
      const notes = this.tsDeclarations(target);
      if (notes) return notes.get(call.imported) ?? null;
    }
    return null;
  }

  /** `@deprecated` notes of a module's exported declarations, or null when it cannot be read. */
  private tsDeclarations(target: string): Map<string, string> | null {
    if (this.tsNotes.has(target)) return this.tsNotes.get(target) ?? null;
    const source = readText(target);
    let notes: Map<string, string> | null = null;
    if (source !== null) {
      notes = new Map();
      const decl = /\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s*export\s+(default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|abstract\s+class)\s*([\w$]*)/g;
      for (const m of source.matchAll(decl)) {
        // A block tag only, as TSDoc/JSDoc define it: `@deprecated` opening a doc
        // line (after optional space and `*`). A mention mid-line or in backticks
        // is prose about the tag, not the tag.
        // The note runs to the next block tag (an `@` opening a doc line); an
        // inline `{@link X}` inside it is part of the note and reads as `X`.
        const tag = /(?:^|\n)[ \t]*\*?[ \t]*@deprecated\b([\s\S]*?)(?=\n[ \t]*\*?[ \t]*@\w|$)/.exec(m[1]);
        if (!tag) continue;
        const note = tag[1]
          .replace(/\{@(?:link|linkcode|linkplain)\s+([^}|\s]+)(?:\s*[|\s]\s*([^}]*))?\}/g, (_, target: string, text?: string) => text?.trim() || target)
          .replace(/^\s*\*\s?/gm, ' ').replace(/\s+/g, ' ').trim();
        notes.set(m[2] ? 'default' : m[3], note);
      }
    }
    this.tsNotes.set(target, notes);
    return notes;
  }
}
