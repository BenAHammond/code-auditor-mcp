/**
 * The values a TypeScript/JavaScript module exports under their own names that
 * are not functions: what a reader of the module's public surface sees as a
 * constant or variable (`export const DEFAULT_TIMEOUT_MS = 5000`), with the doc
 * comment that documents it.
 *
 * A declarator whose initializer is a function (`export const f = () => …`) is
 * excluded: the adapter names that function after its declarator, and the
 * function rules judge it. A name listed in a local `export { a, b }` clause is
 * documented where it is declared, so it is resolved to its declaration.
 * `export default <expression>` has no name and is not included.
 */

import type { ExportedValueInfo } from '../types.js';
import type { Node as TreeSitterNode } from 'web-tree-sitter';
import { toSourceLocation } from '../tree-sitter/converter.js';

/** Declarations that bind names with `const`/`let`/`var`. */
const VALUE_DECLARATIONS = new Set(['lexical_declaration', 'variable_declaration']);

/** Initializers that make the declarator a function, which the function rules own. */
const FUNCTION_VALUES = new Set([
  'arrow_function', 'function_expression', 'function', 'generator_function',
]);

/** One declarator that binds a plain name to a non-function value. */
interface ValueDeclarator {
  name: TreeSitterNode;
  declaration: TreeSitterNode;
}

/**
 * The declarators of one `const`/`let`/`var` declaration that bind a plain
 * identifier to something other than a function. Destructuring patterns bind
 * several names to parts of one value and are left out.
 *
 * @param declaration - A `lexical_declaration` or `variable_declaration`.
 * @returns Its value declarators.
 */
function valueDeclarators(declaration: TreeSitterNode): ValueDeclarator[] {
  const out: ValueDeclarator[] = [];
  for (const child of declaration.namedChildren) {
    if (child.type !== 'variable_declarator') continue;
    const name = child.childForFieldName('name');
    if (name?.type !== 'identifier') continue;
    const value = child.childForFieldName('value');
    if (value && FUNCTION_VALUES.has(value.type)) continue;
    out.push({ name, declaration });
  }
  return out;
}

/** The `export` clause names without a `from` source: local names re-listed. */
function localExportClauseNames(statement: TreeSitterNode): string[] {
  if (statement.childForFieldName('source')) return [];
  const clause = statement.namedChildren.find((c) => c.type === 'export_clause');
  if (!clause) return [];
  const names: string[] = [];
  for (const spec of clause.namedChildren) {
    if (spec.type !== 'export_specifier') continue;
    const local = spec.childForFieldName('name');
    const alias = spec.childForFieldName('alias');
    // `export { a as b }` exports a different name than the one declared; the
    // public name is the alias, and its documentation is still `a`'s.
    if (local && (!alias || alias.text === local.text)) names.push(local.text);
  }
  return names;
}

/**
 * Every exported non-function value of a module.
 *
 * @param root - The module's `program` node.
 * @param docOf - The doc comment text that documents a declaration, or null.
 * @returns One entry per exported value name, in source order.
 */
export function tsExportedValues(
  root: TreeSitterNode,
  docOf: (declaration: TreeSitterNode) => string | null,
): ExportedValueInfo[] {
  const exported = new Map<string, ExportedValueInfo>();
  const locals = new Map<string, ValueDeclarator>();
  const listed: string[] = [];
  const add = (d: ValueDeclarator): void => {
    if (exported.has(d.name.text)) return;
    exported.set(d.name.text, { name: d.name.text, location: toSourceLocation(d.name), doc: docOf(d.declaration) });
  };

  // The run of exported value statements ending on the line above: its last
  // row, and the value whose doc comment covers the run (null when none).
  type ValueRun = { endRow: number; docOn: string | null } | null;
  let run: ValueRun = null;
  for (const statement of root.namedChildren) {
    const previous = run as ValueRun;
    run = null;
    if (VALUE_DECLARATIONS.has(statement.type)) {
      for (const d of valueDeclarators(statement)) locals.set(d.name.text, d);
      continue;
    }
    if (statement.type !== 'export_statement') continue;
    const declaration = statement.childForFieldName('declaration');
    if (declaration && VALUE_DECLARATIONS.has(declaration.type)) {
      const adjacent: boolean = previous !== null && previous.endRow === statement.startPosition.row - 1;
      let docOn: string | null = null;
      for (const d of valueDeclarators(declaration)) {
        add(d);
        const info = exported.get(d.name.text);
        if (!info) continue;
        if (info.doc) docOn ??= info.name;
        else if (adjacent && previous?.docOn) info.sharedDocOn = previous.docOn;
      }
      run = { endRow: statement.endPosition.row, docOn: docOn ?? (adjacent ? previous?.docOn ?? null : null) };
      continue;
    }
    listed.push(...localExportClauseNames(statement));
  }
  for (const name of listed) {
    const d = locals.get(name);
    if (d) add(d);
  }
  return [...exported.values()].sort((a, b) =>
    a.location.start.line - b.location.start.line || a.location.start.column - b.location.start.column);
}
