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

import { isGoTestFile } from './goFiles.js';
import type { ReaderFile } from '../readerFile.js';
import { dirname } from 'node:path';
import type { GoInterfaceMethods, GoPackageBindingFact, GoPackageBinding } from '../../facts/packageBindings.js';
import { buildGoFileBindings, rawImportMap } from './goResolution.js';
import { goBuiltSqlText, goDeclarationResults, type GoSyntaxNode } from './goSqlSafety.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { goArity } from './goArity.js';
import type { GoArity } from '../../facts/functionIndex.js';

/** Each top-level interface type, with the methods and types it lists. */
function goInterfaces(root: ReturnType<typeof getRawNode>): GoInterfaceMethods[] {
  const out: GoInterfaceMethods[] = [];
  for (const declaration of root.namedChildren) {
    if (declaration?.type !== 'type_declaration') continue;
    for (const spec of declaration.namedChildren) {
      const body = spec?.childForFieldName('type');
      const name = spec?.childForFieldName('name')?.text;
      if (!name || body?.type !== 'interface_type') continue;
      const methods: string[] = [];
      const embeds: string[] = [];
      const arity: Record<string, GoArity> = {};
      for (const member of body.namedChildren) {
        if (member?.type === 'method_elem') {
          const method = member.childForFieldName('name')?.text ?? '';
          methods.push(method);
          const counts = goArity(member, spec?.childForFieldName('type_parameters') != null);
          if (method && counts) arity[method] = counts;
        } else if (member?.type === 'type_elem') embeds.push(member.text);
      }
      out.push({ name, methods, embeds, arity });
    }
  }
  return out;
}

/**
 * One Go file's package-scope declarations as a single `GoPackageBindingFact`.
 *
 * @param file - The parsed Go file whose package-scope bindings are projected.
 * @returns A one-element array carrying the file's `{name, binding}` pairs, or
 *   `[]` for a non-Go file. (`*_test.go` files are excluded by the default
 *   `excludePaths` glob, not here.)
 */
export function extractGoPackageBindings(file: ReaderFile): GoPackageBindingFact[] {
  if (file.adapter.name !== 'go') return [];

  const bindings: GoPackageBinding[] = [...buildGoFileBindings(file.ast).entries()].map(
    ([name, binding]) => ({ name, binding }),
  );
  const root = getRawNode(file.ast.root);
  const declared = goDeclarationResults(root);
  const results = [...declared].map(([name, verdicts]) => ({ name, results: verdicts }));
  const rawRoot = getRawNode(file.ast.root);
  return [{
    file: file.file,
    scope: dirname(file.file),
    ...(isGoTestFile(file.file) ? { testOnly: true } : {}),
    bindings,
    results,
    constantSql: goConstantSql(root),
    errorResults: goErrorResultFunctions(root),
    imports: [...rawImportMap(rawRoot)].map(([name, source]) => ({ name, source })),
    interfaces: goInterfaces(rawRoot),
  }];
}

/**
 * The file's top-level functions whose last result is `error`, with their
 * result count: `func load(p string) (Item, error)` → `{load, 2}`. Methods are
 * left out (a call site does not know its receiver's type).
 *
 * @param root The file's `source_file` node.
 * @returns Name and result count per such function.
 */
function goErrorResultFunctions(root: GoSyntaxNode): { name: string; count: number }[] {
  const out: { name: string; count: number }[] = [];
  for (const decl of root.namedChildren) {
    if (decl?.type !== 'function_declaration') continue;
    const name = decl.childForFieldName('name')?.text;
    const result = decl.childForFieldName('result');
    if (!name || !result) continue;
    if (result.type !== 'parameter_list') {
      if (result.text === 'error') out.push({ name, count: 1 });
      continue;
    }
    let count = 0;
    let lastType = '';
    for (const p of result.namedChildren) {
      if (p?.type !== 'parameter_declaration') continue;
      count += Math.max(1, p.namedChildren.filter((c) => c?.type === 'identifier').length);
      lastType = p.childForFieldName('type')?.text ?? '';
    }
    if (lastType === 'error') out.push({ name, count });
  }
  return out;
}

/**
 * The SQL text of each package-level constant declared one name to one value
 * (`const scope = "org_id = $1"`, or built from other constants with `+`), so
 * a query in a sibling file reads it as its own text.
 *
 * @param root The file's `source_file` node.
 * @returns Name and SQL text per such constant.
 */
function goConstantSql(root: GoSyntaxNode): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  for (const decl of root.namedChildren) {
    if (decl?.type !== 'const_declaration') continue;
    for (const spec of decl.namedChildren) {
      if (spec?.type !== 'const_spec') continue;
      const names = spec.namedChildren.filter((c) => c?.type === 'identifier');
      const values = spec.childForFieldName('value')?.namedChildren ?? [];
      if (names.length !== 1 || values.length !== 1 || !names[0] || !values[0]) continue;
      const text = goBuiltSqlText(values[0], 0, true);
      if (text !== null) out.push({ name: names[0].text, text });
    }
  }
  return out;
}
