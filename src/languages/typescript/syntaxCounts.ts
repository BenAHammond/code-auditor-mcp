/**
 * TypeScript / JavaScript raw syntax counts: the "dumb" half of each
 * completeness oracle for this grammar (src/phase/oracles.ts pairs each with
 * its fact measure). Counted straight off the tree, independent of the readers.
 */
import { walkASTNodes } from '../astWalk.js';
import type { ReaderFile } from '../readerFile.js';
import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import type { SyntaxNode } from '../tree-sitter/syntaxTree.js';
import { countNodeTypes, type SyntaxCount } from '../syntaxCounts.js';

/** file-symbols — count function-like, class, and interface declaration nodes
 *  off the tree. An upper bound: a method is a function-like node that rides on
 *  its class symbol, so a class with methods emits fewer symbols than the node
 *  count.
 *
 * @param file The parsed file to count over.
 * @returns The number of function-like, class, and interface declaration nodes.
 */
export function countFileSymbols(file: ReaderFile): number {
  const ast = file.ast;
  return file.adapter.findNodes(ast, {
    custom: (n) =>
      file.adapter.isFunctionBoundary(n) || n.type === 'class_declaration' || n.type === 'interface_declaration',
  }).length;
}

/** imports (TS/JS) — count `import_statement` nodes off the tree.
 *
 * @param file The parsed file to count over.
 * @returns The number of `import_statement` nodes.
 */
export function countImports(file: ReaderFile): number {
  const ast = file.ast;
  return file.adapter.findNodes(ast, {
    type: 'import_statement',
  }).length;
}

/** export-form (TS/JS) — count `export_statement` nodes off the tree.
 *
 * @param file The parsed file to count over.
 * @returns The number of `export_statement` nodes.
 */
export function countExportForm(file: ReaderFile): number {
  const ast = file.ast;
  return file.adapter.findNodes(ast, {
    type: 'export_statement',
  }).length;
}

/** The declaration node types `collectExports` (exportCollection.ts) treats as
 *  a declaration wrapped by `export`. Kept here (not imported) so the oracle is
 *  an independent count, not the producer's own `EXPORT_DECLARATION_TYPES`. */
const EXPORT_DECLARATION_TYPES = new Set([
  'class_declaration',
  'abstract_class_declaration',
  'function_declaration',
  'generator_function_declaration',
  'lexical_declaration',
  'variable_declaration',
  'interface_declaration',
  'enum_declaration',
  'type_alias_declaration',
  'function_signature',
  'internal_module',
  'module',
  'import_alias',
  'ambient_declaration',
]);

/** A lower bound on the names an exported declaration binds: one per declarator
 *  named by an identifier (a destructuring pattern counts none), the declaration
 *  inside `declare …`, else one when it carries an identifier name. */
function declarationNames(decl: SyntaxNode): string[] {
  if (decl.type === 'ambient_declaration') {
    const inner = decl.namedChildren.find((c) => EXPORT_DECLARATION_TYPES.has(c.type));
    return inner ? declarationNames(inner) : [];
  }
  if (decl.type === 'lexical_declaration' || decl.type === 'variable_declaration') {
    return decl.namedChildren.flatMap((c) => {
      const name = c.type === 'variable_declarator' ? c.childForFieldName('name') : null;
      return name?.type === 'identifier' ? [name.text] : [];
    });
  }
  if (decl.type === 'import_alias') return decl.namedChildren[0]?.type === 'identifier' ? [decl.namedChildren[0].text] : [];
  const name = decl.childForFieldName('name');
  return name && (name.type === 'identifier' || name.type === 'type_identifier') ? [name.text] : [];
}

/** Iterate an AST subtree (inclusive) for nodes matching a predicate — the
 *  `collectNodes` walk the producer uses, re-declared so the oracle does not
 *  share the producer's traversal. */
function walkMatching(root: ASTNode, pred: (n: ASTNode) => boolean): ASTNode[] {
  const out: ASTNode[] = [];
  walkASTNodes(root, (n) => {
    if (pred(n)) out.push(n);
  });
  return out;
}

/** TypeScript / JavaScript node types whose value is a function (counted
 *  independently of the reader's shape table, which this count cross-checks). */
const FUNCTION_VALUE_TYPES = new Set([
  'function_expression', 'arrow_function', 'generator_function', 'function',
]);

/**
 * The exported non-function values `extractExportedValues` should report,
 * counted from the other direction: every `variable_declarator` of a top-level
 * `const`/`let`/`var` that binds a plain identifier to a non-function value,
 * counted once when its declaration is wrapped by `export`, or when its name is
 * listed un-aliased in a local `export { … }` clause.
 *
 * @param file The parsed file to count over.
 * @returns The number of distinct exported value names.
 */
export function countExportedValues(file: ReaderFile): number {
  const root = getRawNode(file.ast.root);
  const listed = new Set<string>();
  for (const stmt of root.namedChildren) {
    if (stmt.type !== 'export_statement' || stmt.childForFieldName('source')) continue;
    for (const spec of stmt.descendantsOfType('export_specifier')) {
      const local = spec?.childForFieldName('name');
      const alias = spec?.childForFieldName('alias');
      if (local && (!alias || alias.text === local.text)) listed.add(local.text);
    }
  }
  const names = new Set<string>();
  for (const declarator of root.descendantsOfType('variable_declarator')) {
    const name = declarator?.childForFieldName('name');
    if (name?.type !== 'identifier') continue;
    const value = declarator.childForFieldName('value');
    if (value && FUNCTION_VALUE_TYPES.has(value.type)) continue;
    const declaration = declarator.parent;
    const owner = declaration?.parent;
    if (!declaration || !owner) continue;
    const wrapped = owner.type === 'export_statement' && owner.parent?.type === 'program';
    const topLevel = owner.type === 'program';
    if (wrapped || (topLevel && listed.has(name.text))) names.add(name.text);
  }
  return names.size;
}

/** Strip surrounding quotes from a string-literal node text. */
function unquoteText(text: string): string {
  if (text.length >= 2 && (text[0] === '"' || text[0] === "'" || text[0] === '`')) {
    return text.slice(1, -1);
  }
  return text;
}

/** export-symbols — count the exported names the producer emits, mirroring
 *  `collectExports` (one fragment per named / default / star-reexported name,
 *  over the file's own top-level statements: an `export` inside `declare module`
 *  or a namespace is not the file's).
 *  A raw `export_statement` count is neither an upper nor a lower bound here: it
 *  under-counts multi-name `export { a, b, c }` (one statement, three names) and
 *  over-counts the empty `export {}` (one statement, zero names). So this counts
 *  the same units the producer does: named `export_specifier`s carrying a leading
 *  identifier, one declaration-wrapped name, one default identifier, and the
 *  `export * from '…'` star re-export.
 *
 * @param file The parsed file to count over.
 * @returns The number of exported names `collectExports` would emit.
 */
export function countExportSymbols(file: ReaderFile): number {
  const astFile = file;
  const { ast, adapter, source } = astFile;
  let n = 0;
  const stmts = adapter.findNodes(ast, { type: 'export_statement' }).filter((s) => getRawNode(s)?.parent?.type === 'program');
  const declared = new Set<string>();

  for (const stmt of stmts) {
    const children = adapter.getChildren(stmt);
    const raw = getRawNode(stmt);
    const isDefault = children.some(
      (c) => c.type === 'default' || adapter.getNodeText(c, source) === 'default',
    );
    const sourceChild = children.find(
      (c) => c.type === 'string' || c.type === 'string_fragment' || c.type === 'template_string',
    );
    const src = sourceChild ? unquoteText(adapter.getNodeText(sourceChild, source)) : undefined;

    // Named export specifiers — one per specifier that names an identifier.
    for (const spec of walkMatching(stmt, (x) => x.type === 'export_specifier')) {
      const id = walkMatching(spec, (x) => x.type === 'identifier' || x.type === 'property_identifier')[0];
      if (id) n++;
    }

    // A declaration wrapped by export: each name it binds, once (overloads share one); then no default/star.
    const decl = raw?.namedChildren.find((c) => EXPORT_DECLARATION_TYPES.has(c.type));
    if (decl) {
      const names = declarationNames(decl);
      for (const name of names) {
        if (declared.has(`${isDefault}\0${name}`)) continue;
        declared.add(`${isDefault}\0${name}`);
        n++;
      }
      if (names.length === 0 && isDefault) n++;
      continue;
    }

    // `export = x` and `export default <expression>`: one default each.
    if (raw?.children.some((c) => c.type === '=')) {
      n++;
      continue;
    }
    if (isDefault && raw?.childForFieldName('value')) n++;

    // `export * from '…'`.
    const star = children.some((c) => adapter.getNodeText(c, source) === '*');
    if (star && src) n++;
  }

  return n;
}

/** react-component — count `jsx_element` + `jsx_self_closing_element` nodes off
 *  the tree; the measured side sums each component's `jsxElementDetails` (one per
 *  JSX element occurrence, nested included), so the residual is JSX that sits
 *  outside a component. */
export const countJsxElements = countNodeTypes(['jsx_element', 'jsx_self_closing_element']);

/** function-index — count `function_declaration` + `arrow_function` nodes. A
 *  function declaration is emitted one-to-one; an arrow is emitted only when
 *  bound to a `variable_declarator`, so a bare callback arrow is a residual by
 *  design (the producer legitimately skips it). Class components and
 *  `memo`/`forwardRef` wrappers that are not a function/arrow are under-counted
 *  (a safe bound, never a false shortfall). */
const countFunctionIndex = countNodeTypes(['function_declaration', 'arrow_function']);

/** cross-language-entities — count the entity-declaring node types the
 *  cross-language extractor projects: TS/JS function/method/arrow/interface, and
 *  Go function + type_spec. */
const countCrossLanguageEntities = countNodeTypes(['function_declaration', 'method_definition', 'arrow_function', 'interface_declaration']);

/** code-block — count the block nodes (functions, classes, control-flow) plus the
 *  fragment nodes (object literals, call expressions) the DRY extractor projects.
 *  Methods are emitted through both the function walk and the class walk, so the
 *  single node count under-counts them (safe); object literals outside a
 *  declarator/assignment value are a residual. */
const countCodeBlocks = countNodeTypes([
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'arrow_function',
  'method_definition',
  'class_declaration',
  'abstract_class_declaration',
  'if_statement',
  'for_statement',
  'for_in_statement',
  'while_statement',
  'do_statement',
  'switch_statement',
  'try_statement',
  'object',
  'call_expression',
]);

/** file-imports — count the static import nodes (`import_statement` for TS/JS,
 *  `import_spec` for Go). The producer's `imports` array is a deduped set, so
 *  duplicate specifiers are a residual; re-exports and dynamic `import()` are
 *  under-counted (safe). */
const countFileImports = countNodeTypes(['import_statement']);

/** security-candidates — count `call_expression` + `template_string` nodes.
 *  Every candidate is either a call (command-injection / dynamic-require) or a
 *  sink-reaching template (unescaped-html), so this upper-bounds the candidate
 *  count. Residual = the large majority of calls/templates that are not
 *  security-relevant. */
const countCallsAndTemplates = countNodeTypes(['call_expression', 'template_string']);

/** loop-queries — count loop nodes. The producer emits one candidate per loop
 *  whose body issues a DB call; this counts every loop. Residual = loops whose
 *  body holds no DB call. */
const countLoops = countNodeTypes(['for_statement', 'for_in_statement', 'while_statement', 'do_statement']);

/** Call expressions plus string literals (the adapter decides what a string
 *  literal is in each grammar). */
function countCallsAndStrings(file: ReaderFile): number {
  return file.adapter.findNodes(file.ast, { custom: (n) => n.type === 'call_expression' || file.adapter.isStringLiteral(n) }).length;
}

/** TypeScript / JavaScript's raw syntax counts, by the oracle they serve. */
export const TS_SYNTAX_COUNTS: Readonly<Record<string, SyntaxCount>> = {
  fileSymbols: countFileSymbols,
  imports: countImports,
  exportForm: countExportForm,
  exportedValues: countExportedValues,
  exportSymbols: countExportSymbols,
  jsxElements: countJsxElements,
  functionIndex: countFunctionIndex,
  crossLanguageEntities: countCrossLanguageEntities,
  codeBlocks: countCodeBlocks,
  fileImports: countFileImports,
  securityCandidates: countCallsAndTemplates,
  dataAccessCalls: countCallsAndTemplates,
  loopQueries: countLoops,
  schemaUsage: countCallsAndStrings,
};
