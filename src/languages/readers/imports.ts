/**
 * Spec 68 §3.2 — the per-file `imports` producer.
 *
 * Projects the adapter's `extractImports` (`ImportInfo[]`) onto the serializable
 * `ImportFact`: `source` plus the 1-based start position. The `duplicate-import`
 * rule groups by `(file, source)`, so the fact keeps `file` on every element and
 * the rule re-does the per-file grouping the legacy analyzer did implicitly by
 * running `checkDuplicateImports` once per AST.
 */

import type { ReaderFile } from '../readerFile.js';
import type { ImportFact } from '../../facts/imports.js';
import type { ImportSpecifier } from '../types.js';

/** The statement's bindings as written: default name, namespace, named imports. */
function bindingsOf(specifiers: readonly ImportSpecifier[]): NonNullable<ImportFact['bindings']> {
  const def = specifiers.find((s) => s.isDefault);
  const ns = specifiers.find((s) => s.isNamespace);
  return {
    default: def ? def.alias ?? def.name : null,
    namespace: ns ? `* as ${ns.alias ?? ns.name}` : null,
    named: specifiers.filter((s) => !s.isDefault && !s.isNamespace).map((s) => (s.alias && s.alias !== s.name ? `${s.name} as ${s.alias}` : s.name)),
  };
}

/**
 * One file's import statements as `ImportFact[]`.
 *
 * @param file - The parsed file whose imports are projected.
 * @returns The file's imports with their 1-based start position.
 */
export function extractImports(file: ReaderFile): ImportFact[] {
  const infos = file.adapter.extractImports(file.ast);
  return infos.map((imp) => ({
    file: file.file,
    source: imp.source,
    line: imp.location.start.line,
    column: imp.location.start.column,
    isTypeOnly: imp.isTypeOnly,
    bindings: bindingsOf(imp.specifiers),
  }));
}
