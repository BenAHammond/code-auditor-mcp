/**
 * Spec 70 Item 4 (2a) — the per-file `go-package-bindings` producer.
 *
 * Projects `buildGoFileBindings` (goResolution.ts) — the exact per-file half of
 * the legacy `buildGoPackageBindings` — onto the serializable package-scope
 * symbol set the cross-file receiver-provenance fixed point groups by directory
 * and merges first-wins. Using the exact legacy extractor (not a
 * re-implementation) makes the per-file binding set byte-identical by
 * construction, so the parity assertion in step 2.5 is a diff of the wiring, not
 * of the extraction.
 */

import { dirname } from 'node:path';
import type { AstFile, GoPackageBindingFact, GoPackageBinding } from './types.js';
import { buildGoFileBindings } from '../languages/go/goResolution.js';

/**
 * Each Go package directory's package-level `const` names, across its files.
 * A Go constant holds only a compile-time value, so SQL built from one carries
 * nothing a caller chose — the SQL rules use this to settle a name the per-file
 * pass found declared in a sibling file.
 *
 * @param facts - The `go-package-bindings` facts (one per Go file).
 * @returns Directory → the `const` names declared in any of its files.
 */
export function goPackageConstantsByDir(facts: readonly GoPackageBindingFact[]): Map<string, ReadonlySet<string>> {
  const byDir = new Map<string, Set<string>>();
  for (const fact of facts) {
    const dir = dirname(fact.file);
    const names = byDir.get(dir) ?? new Set<string>();
    for (const { name, binding } of fact.bindings) if (binding.kind === 'const') names.add(name);
    byDir.set(dir, names);
  }
  return byDir;
}

/**
 * True when a Go SQL site's only unproven parts are sibling-file names that are
 * all package constants (an empty list never settles anything).
 *
 * @param file - The file of the SQL site.
 * @param names - The sibling-file names the site is safe given.
 * @param constantsByDir - From {@link goPackageConstantsByDir}.
 * @returns True when every name is a `const` of the file's package.
 */
export function settledBySiblingConstants(
  file: string,
  names: readonly string[],
  constantsByDir: ReadonlyMap<string, ReadonlySet<string>>,
): boolean {
  if (names.length === 0) return false;
  const constants = constantsByDir.get(dirname(file));
  return constants !== undefined && names.every((n) => constants.has(n));
}

/**
 * One Go file's package-scope declarations as a single `GoPackageBindingFact`.
 *
 * @param file - The parsed Go file whose package-scope bindings are projected.
 * @returns A one-element array carrying the file's `{name, binding}` pairs, or
 *   `[]` for a non-Go file. (`*_test.go` files are excluded by the default
 *   `excludePaths` glob, not here.)
 */
export function extractGoPackageBindings(file: AstFile): GoPackageBindingFact[] {
  if (file.adapter.name !== 'go') return [];

  const bindings: GoPackageBinding[] = [...buildGoFileBindings(file.ast).entries()].map(
    ([name, binding]) => ({ name, binding }),
  );
  return [{ file: file.file, bindings }];
}
