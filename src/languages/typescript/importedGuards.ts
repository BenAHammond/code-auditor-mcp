/**
 * Settling a TypeScript SQL site whose only unproven values pass through a
 * validator imported from another module.
 *
 * The per-file safety pass reads a guard the file declares (tsValidators.ts)
 * but cannot see an imported one's body, and a guard's name says nothing
 * about what it checks. So the pass reports such a value as safe only given
 * the import, as one token per value ({@link tsGuardToken}): the imported
 * calls made on it before the use. The site is settled here when the module
 * each import resolves to exports, under that name, a function that throws
 * for the argument unless it is identifier text — read from its
 * `export-symbols` fact; a file outside a scoped run is parsed now and given
 * the same fact, so a scoped run and a full run agree.
 */

import path from 'node:path';
import type { ReaderFile } from '../readerFile.js';
import { readText } from '../readText.js';
import type { ExportSymbolFact } from '../../facts/imports.js';
import { extractExportSymbols } from './exportSymbols.js';
import { LanguageRegistry } from '../LanguageRegistry.js';
import { inRepoFileSet } from '../receiverResolution.js';
import { resolveSpecifier } from './specifierResolution.js';
import { parseFile } from '../adapterBridge.js';
import { isTsGuardToken, parseTsGuardToken } from './tsValidators.js';

/** Settles the TypeScript tokens of one run. */
export interface TsGuardSurface {
  /**
   * @param file - The file of the SQL site (absolute, as facts carry it).
   * @param names - The site's tokens.
   * @returns True when every token names at least one imported validator.
   */
  settles(file: string, names: readonly string[]): boolean;
}

/**
 * The export-symbols of a file the run did not parse, or none when it cannot
 * be read or parsed.
 *
 * @param file - The file's absolute path.
 * @returns Its facts, as `extractExportSymbols` builds them.
 */
function outsideExports(file: string): ExportSymbolFact[] {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(file);
  if (!adapter) return [];
  const source = readText(file);
  if (source === null) return [];
  const ast = parseFile(file, source);
  return ast ? extractExportSymbols({ file, ast, adapter, source } as ReaderFile) : [];
}

/** A re-export chain longer than this is not followed. */
const MAX_REEXPORT_DEPTH = 5;

/**
 * The run's settling surface for TypeScript tokens.
 *
 * @param exportFacts - The run's `export-symbols` facts.
 * @param projectRoot - The absolute project root (relative and `@/` imports).
 * @param scoped - True for a scoped run: files outside it still resolve.
 * @returns The surface.
 */
export function tsGuardSurface(
  exportFacts: readonly ExportSymbolFact[],
  projectRoot: string,
  scoped?: boolean,
): TsGuardSurface {
  const byFile = new Map<string, ExportSymbolFact[]>();
  for (const fact of exportFacts) {
    const list = byFile.get(fact.file);
    if (list) list.push(fact);
    else byFile.set(fact.file, [fact]);
  }
  const files = inRepoFileSet(byFile.keys(), { scoped, projectRoot });

  // A file outside a scoped run gets the export-symbols fact a full run would
  // have built for it, from the same extractor, so both runs agree.
  const exportsOf = (file: string): readonly ExportSymbolFact[] => {
    let facts = byFile.get(file);
    if (!facts) {
      facts = outsideExports(file);
      byFile.set(file, facts);
    }
    return facts;
  };

  /** Whether a module exports `f` as `name`: `default` is the default fact; a named
   *  lookup never takes it (`export default assertTable` beside `export { assertTable }`). */
  const exportsAs = (f: ExportSymbolFact, name: string): boolean =>
    name === 'default' ? f.isDefault || f.exported === 'default' : !f.isDefault && (f.exported ?? f.name) === name;

  const validates = (file: string, exportName: string, position: number, depth: number): boolean => {
    const facts = exportsOf(file);
    // Importers ask by the exported name (`export { check as validateId }`); `validates` is the local binding's.
    const own = facts.find((f) => !f.source && exportsAs(f, exportName));
    if (own) return own.validates?.includes(position) ?? false;
    if (depth >= MAX_REEXPORT_DEPTH) return false;
    // `export { x } from './y'`, `export { x as y } from './z'` or `export * from './y'`: follow to its module, by the name it uses there.
    return facts
      .filter((f) => f.source && ((f.exported ?? f.name) === exportName || f.name === '*'))
      .some((f) => {
        if (!f.source) return false;
        const next = resolveSpecifier(f.source, file, files, projectRoot);
        return next.kind === 'in-repo' && validates(next.path, f.name === '*' ? exportName : f.name, position, depth + 1);
      });
  };

  return {
    settles(file, names) {
      if (names.length === 0 || !names.every(isTsGuardToken)) return false;
      const importer = path.resolve(file);
      return names.every((name) => {
        return parseTsGuardToken(name).some(([specifier, exportName, position]) => {
          const target = resolveSpecifier(specifier, importer, files, projectRoot);
          return target.kind === 'in-repo' && validates(target.path, exportName, position, 0);
        });
      });
    },
  };
}
