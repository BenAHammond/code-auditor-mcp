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
import { readdirSync } from 'fs';
import type { ImportedCall } from '../../facts/calls.js';
import type { DeprecationNotes } from '../languageSupportTypes.js';
import { readText } from '../readText.js';
import { isGoSourceFile, isGoTestFile } from './goFiles.js';
import { parseGoModulePath } from './goModules.js';
import stdlibDeprecated from './stdlib-deprecated.json' with { type: 'json' };

/** Strips Go doc link brackets: `[os.ReadFile]` → `os.ReadFile`. */
const plainDoc = (s: string): string => s.replace(/\[([^\]]+)\]/g, '$1');

const GO_STDLIB = stdlibDeprecated as { packages: Record<string, string>; functions: Record<string, Record<string, string>> };

/** Go: `Deprecated:` doc paragraphs in the declaring package (or the standard library's table), caching each package and go.mod. */
export class GoDeprecationNotes implements DeprecationNotes {
  private readonly goNotes = new Map<string, Map<string, string>>();
  private readonly goMods = new Map<string, { dir: string; module: string } | null>();

  /**
   * The deprecation note of the declaration an imported call resolves to.
   * @param file - The calling file's absolute path.
   * @param call - The imported call.
   * @returns The note (possibly empty), or null when the declaration is not deprecated.
   */
  noteFor(file: string, call: ImportedCall): string | null {
    const std = GO_STDLIB.functions[call.specifier]?.[call.imported] ?? GO_STDLIB.packages[call.specifier];
    if (std !== undefined) return plainDoc(std);
    const mod = this.goModule(path.dirname(file));
    if (!mod || !call.specifier.startsWith(`${mod.module}/`)) return null;
    const dir = path.join(mod.dir, call.specifier.slice(mod.module.length + 1));
    if (dir === path.dirname(file)) return null;
    return this.goDeclarations(dir).get(call.imported) ?? null;
  }

  /** `Deprecated:` notes of a Go package directory's exported functions. */
  private goDeclarations(dir: string): Map<string, string> {
    const hit = this.goNotes.get(dir);
    if (hit) return hit;
    const notes = new Map<string, string>();
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((f) => isGoSourceFile(f) && !isGoTestFile(f));
    } catch {
      // no such package directory
    }
    for (const f of files) {
      const source = readText(path.join(dir, f)) ?? '';
      for (const m of source.matchAll(/((?:^[ \t]*\/\/.*\n)+)func\s+([A-Z]\w*)\s*[[(]/gm)) {
        const doc = m[1].replace(/^[ \t]*\/\/ ?/gm, '');
        const para = doc.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p.startsWith('Deprecated:'));
        if (para) notes.set(m[2], plainDoc(para.slice('Deprecated:'.length).replace(/\s+/g, ' ').trim()));
      }
    }
    this.goNotes.set(dir, notes);
    return notes;
  }

  /** The nearest go.mod's directory and module path, from `dir` upward. */
  private goModule(dir: string): { dir: string; module: string } | null {
    if (this.goMods.has(dir)) return this.goMods.get(dir) ?? null;
    const text = readText(path.join(dir, 'go.mod'));
    const module = text === null ? null : parseGoModulePath(text);
    const parent = path.dirname(dir);
    const result = module ? { dir, module } : parent === dir ? null : this.goModule(parent);
    this.goMods.set(dir, result);
    return result;
  }
}
