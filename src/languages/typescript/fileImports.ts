/**
 * TypeScript / JavaScript half of the `file-imports` fact: static imports
 * and `export … from` re-exports, static-string dynamic `import()` /
 * `require()`, `export` presence, and the value imports / type exports the
 * dead-module check reads. Computed-specifier dynamic imports are kept as
 * unresolved (a coverage diagnostic, not an edge).
 */
import { walkAST, getNodeText, getFieldNode } from '../adapterBridge.js';
import type { AST, ASTNode } from '../types.js';
import type { FileImportsFact } from '../../facts/imports.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import type { SyntaxNode } from '../tree-sitter/syntaxTree.js';

/**
 * Detect a dynamic `import('…')`/`require('…')` call expression. Returns `{ specifier }` for a static-string argument,
 * `{ computed, expression }` for a computed specifier, or `null` otherwise.
 */
function dynamicImport(node: ASTNode, sourceCode: string): { specifier: string } | { computed: boolean; expression: string } | null {
  if (node.type !== 'call_expression') return null;
  const fn = node.children?.[0];
  const isImport = fn?.type === 'import';
  const isRequire = fn?.type === 'identifier' && getNodeText(fn, sourceCode) === 'require';
  if (!isImport && !isRequire) return null;

  const args = node.children?.find((c) => c.type === 'arguments');
  const stringNode = args?.children?.find((c) => c.type === 'string');
  if (stringNode) {
    const text = getNodeText(stringNode, sourceCode);
    if (text.length >= 2) {
      return { specifier: text.slice(1, -1) };
    }
  }

  // A template literal with no `${…}` substitution is a compile-time constant,
  // not a computed specifier — `import(\`@babel/plugin-syntax-jsx\`)` resolves
  // to an edge just like `import('@babel/plugin-syntax-jsx')`. Only an
  // interpolated template (`` import(`./${name}.js`) ``) is genuinely computed.
  const templateNode = args?.children?.find(
    (c) => c.type === 'template_string',
  );
  if (templateNode) {
    const hasSubstitution = (templateNode.children ?? []).some(
      (c) => c.type === 'template_substitution',
    );
    if (!hasSubstitution) {
      const t = getNodeText(templateNode, sourceCode);
      if (t.length >= 2 && t.startsWith('`') && t.endsWith('`')) {
        return { specifier: t.slice(1, -1) };
      }
    }
  }

  // Computed specifier — the target module cannot be resolved statically.
  const named = args?.children?.[0];
  const expression = named
    ? getNodeText(named, sourceCode)
    : args ? getNodeText(args, sourceCode).replace(/^\(|\)$/g, '').trim() : '';
  return { computed: true, expression };
}

/**
 * Whether an export statement exposes anything: a declaration, a default, a
 * re-export, or a named list with at least one name. `export {}` does not.
 *
 * @param node - An `export_statement` node.
 * @returns False only for an empty export list.
 */
function exposesSomething(node: ASTNode): boolean {
  const children = (node.children ?? []).filter((c) => c.type !== 'export' && c.type !== ';');
  if (children.length !== 1 || children[0].type !== 'export_clause') return true;
  return (children[0].children ?? []).some((c) => c.type === 'export_specifier');
}

/** The re-homed `ClFileInfo` walk: imports, export presence, unresolved dynamics. */
function collectFileInfo(
  root: ASTNode,
  sourceCode: string,
): { imports: string[]; hasExports: boolean; unresolvedDynamicImports: Array<{ line: number; expression: string }> } {
  const imports = new Set<string>();
  const unresolvedDynamicImports: Array<{ line: number; expression: string }> = [];
  let hasExports = false;
  // Only a top-level export makes a file a module that something must import
  // (TypeScript handbook, Modules). An `export` inside `declare module '*.svg'
  // { … }` or a namespace is part of an ambient declaration the compiler loads
  // from tsconfig, and a bare `export {}` (written so `declare global` is
  // allowed) exposes nothing.
  const topLevel = new Set(root.children ?? []);
  walkAST(root, (node) => {
    if (node.type === 'import_statement') {
      // `import db = require('./db')` keeps its string inside the require clause.
      const requireClause = node.children?.find((c) => c.type === 'import_require_clause');
      const source = getFieldNode(node, 'source') ?? requireClause?.children?.find((c) => c.type === 'string');
      if (source) {
        const text = getNodeText(source, sourceCode);
        imports.add(text.replace(/^['"]|['"]$/g, ''));
      }
    } else if (node.type === 'import_declaration') {
      for (const spec of node.children ?? []) {
        if (spec.type === 'import_spec') {
          const p = getFieldNode(spec, 'path');
          if (p) {
            const text = getNodeText(p, sourceCode);
            imports.add(text.replace(/^['"]|['"]$/g, ''));
          }
        }
      }
    } else if (node.type === 'export_statement') {
      if (topLevel.has(node) && exposesSomething(node)) hasExports = true;
      // Re-exports (`export { x } from './y'`, `export * from './y'`) are import
      // edges for reachability: a barrel re-exporting a module marks it live.
      const source = getFieldNode(node, 'source');
      if (source) {
        const text = getNodeText(source, sourceCode);
        imports.add(text.replace(/^['"]|['"]$/g, ''));
      }
    } else if (node.type === 'call_expression') {
      const dyn = dynamicImport(node, sourceCode);
      if (dyn && 'specifier' in dyn) {
        imports.add(dyn.specifier);
      } else if (dyn) {
        unresolvedDynamicImports.push({ line: node.location.start.line, expression: dyn.expression });
      }
    }
  });
  return { imports: [...imports], hasExports, unresolvedDynamicImports };
}

/** A raw tree-sitter node: the bridge AST drops the `type` keyword this walk needs. */
type RawNode = SyntaxNode;

/** The module specifier of an import/export statement's `source` string, or of the string
 *  in `import db = require('./db')`. */
function rawSpecifier(node: RawNode): string | null {
  const source = node.childForFieldName('source')
    ?? node.children.find((c) => c.type === 'import_require_clause')?.children.find((c) => c.type === 'string');
  return source ? source.text.replace(/^['"`]|['"`]$/g, '') : null;
}

/** The name a specifier imports or exports (`a` in `a as b`). */
function specifierName(spec: RawNode): string {
  return (spec.childForFieldName('name') ?? spec.children.find((c) => c.type === 'identifier'))?.text ?? spec.text;
}

/** Whether a specifier carries its own `type` modifier (`{ type A }`). */
function isTypeSpecifier(spec: RawNode): boolean {
  return spec.children.some((k) => k.type === 'type');
}

/**
 * The names a specifier list takes as values, or `'type-only'` when every
 * specifier is marked `type` (the whole statement is erased).
 */
function valueSpecifierNames(list: RawNode, specType: string): string[] | 'type-only' {
  const specs = list.children.filter((c) => c.type === specType);
  const values = specs.filter((c) => !isTypeSpecifier(c));
  if (specs.length > 0 && values.length === 0) return 'type-only';
  return values.map(specifierName);
}

/** The name an export specifier publishes (`b` in `a as b`). */
function exportedName(spec: RawNode): string {
  return (spec.childForFieldName('alias') ?? spec.childForFieldName('name'))?.text ?? specifierName(spec);
}

/**
 * A TS/JS file's value imports and type-only exports, read from the raw tree:
 * the bridge AST drops the `type` keyword, so `import type { A }` and
 * `import { A }` look identical there.
 */
function collectValueImports(root: RawNode): { valueImports: NonNullable<FileImportsFact['valueImports']>; typeExports: string[] } {
  const valueImports: NonNullable<FileImportsFact['valueImports']> = [];
  const typeExports: string[] = [];
  for (const node of root.children) {
    const line = node.startPosition.row + 1;
    if (node.type === 'import_statement') {
      if (node.children.some((c) => c.type === 'type')) continue;
      const specifier = rawSpecifier(node);
      if (!specifier) continue;
      const clause = node.children.find((c) => c.type === 'import_clause');
      if (!clause) { valueImports.push({ specifier, names: null, line }); continue; }
      const whole = clause.children.some((c) => c.type === 'identifier' || c.type === 'namespace_import');
      const named = clause.children.find((c) => c.type === 'named_imports');
      const names = named ? valueSpecifierNames(named, 'import_specifier') : [];
      if (names === 'type-only' && !whole) continue;
      valueImports.push({ specifier, names: whole || names === 'type-only' ? null : names, line });
    } else if (node.type === 'export_statement') {
      const declaration = node.childForFieldName('declaration');
      if (declaration && (declaration.type === 'interface_declaration' || declaration.type === 'type_alias_declaration')) {
        const name = declaration.childForFieldName('name');
        if (name) typeExports.push(name.text);
        continue;
      }
      const clause = node.children.find((c) => c.type === 'export_clause');
      const specs = clause ? clause.children.filter((c) => c.type === 'export_specifier') : [];
      const typeOnlyStatement = node.children.some((c) => c.type === 'type');
      // `export type { X }` / `export { type X }`: X is published as a type only.
      for (const spec of specs) if (typeOnlyStatement || isTypeSpecifier(spec)) typeExports.push(exportedName(spec));
      const specifier = rawSpecifier(node);
      if (!specifier || typeOnlyStatement) continue;
      const names = clause ? valueSpecifierNames(clause, 'export_specifier') : null;
      if (names === 'type-only') continue;
      valueImports.push({ specifier, names, line, reexport: true });
    }
  }
  return { valueImports, typeExports };
}

/**
 * A TypeScript / JavaScript file's imports fact.
 * @param ast - The parsed file.
 * @param filePath - The file's path.
 * @param sourceCode - The file's source text.
 * @returns The fact.
 */
export function tsFileImports(ast: AST, filePath: string, sourceCode: string): FileImportsFact {
  const info = collectFileInfo(ast.root, sourceCode);
  return {
    file: filePath,
    imports: info.imports,
    hasExports: info.hasExports,
    unresolvedDynamicImports: info.unresolvedDynamicImports,
    ...collectValueImports(getRawNode(ast.root)),
  };
}
