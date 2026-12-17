/**
 * Synchronous facade over tree-sitter LanguageAdapter.
 *
 * All public functions assert that tree-sitter parsers have been initialized
 * (entry points MUST call initParsers() first). An uninitialized call is a
 * programmer error and throws — the adapterBridge is never meant to recover.
 *
 * This module replaces the old TypeScript compiler API utils (astParser.ts,
 * astUtils.ts) with tree-sitter-powered equivalents that work through the
 * LanguageAdapter interface.
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';
import type { AST, ASTNode, SourceLocation } from './types.js';
import { LanguageRegistry } from './LanguageRegistry.js';
import { toASTNode, isFunctionType, isClassType, isLoopType, isConditionalType } from './tree-sitter/converter.js';
import { getRawNode } from './tree-sitter/rawNode.js';
import { getParser, isInitialized } from './tree-sitter/parser.js';
import { parseJsonSource } from './json/JsonAdapter.js';

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

function assertInitialized(): void {
  if (!isInitialized()) {
    throw new Error(
      'Tree-sitter parsers not initialized. Call initParsers() before using adapterBridge.'
    );
  }
}

// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------

/**
 * Parse a file synchronously into an AST.
 * Returns null on failure (no exceptions for parse errors).
 * @param content
 * @param filePath
 * @returns
 */
export function parseFile(filePath: string, content: string): AST | null {
  assertInitialized();

  const registry = LanguageRegistry.getInstance();
  const adapter = registry.getAdapterForFile(filePath);
  if (!adapter) return null;

  // adapter.parse() is async per the interface, but the tree-sitter implementation
  // is entirely synchronous. We call it via a sync path through the parser directly.
  return parseWithTreeSitter(filePath, content);
}

/**
 * Direct tree-sitter parse — bypasses the async adapter interface.
 *
 * `.json` is the one non-tree-sitter format (Spec 68 Amendment 1): it is parsed
 * by the position-preserving {@link JsonAdapter}, so it routes to
 * {@link parseJsonSource} rather than a tree-sitter grammar (no JSON grammar
 * ships in this repository).
 */
function parseWithTreeSitter(filePath: string, content: string): AST | null {
  if (filePath.toLowerCase().endsWith('.json')) {
    const { root, errors } = parseJsonSource(content);
    return { root, language: 'json', filePath, errors, dispose: () => {} };
  }
  const isTsx = filePath.endsWith('.tsx') || filePath.endsWith('.jsx');
  const isGo = filePath.endsWith('.go');
  const isCss = filePath.endsWith('.css');
  const isScss = filePath.endsWith('.scss');
  const isLua = filePath.toLowerCase().endsWith('.lua');
  const lang = isGo ? 'go'
    : isLua ? 'lua'
    : isTsx ? 'tsx'
    : isCss ? 'css'
    : isScss ? 'scss'
    : 'typescript';
  const grammarKey = lang;

  const parser = getParser(grammarKey, isTsx && !isGo && !isLua);
  const tree = parser.parse(content);
  if (!tree) return null;

  const root = toASTNode(tree.rootNode, undefined, lang);

  const errors: Array<{ message: string; location: SourceLocation; severity: 'error' | 'warning' }> = [];
  collectErrors(tree.rootNode, errors);

  return { root, language: lang, filePath, errors, dispose: () => tree.delete() };
}

function collectErrors(node: TreeSitterNode, errors: AST['errors']): void {
  if (node.isError || node.type === 'ERROR') {
    errors.push({
      message: `Parse error near "${node.text.slice(0, 40)}"`,
      location: {
        // +1: tree-sitter positions are 0-based; toSourceLocation invariant requires 1-based
        start: { line: node.startPosition.row + 1, column: node.startPosition.column + 1 },
        end: { line: node.endPosition.row + 1, column: node.endPosition.column + 1 },
      },
      severity: 'error',
    });
  }
  for (const child of node.children) {
    collectErrors(child, errors);
  }
}

// ---------------------------------------------------------------------------
// Traversal
// ---------------------------------------------------------------------------

/**
 * Walk an AST depth-first, calling visitor for each node.
 * @param depth
 * @param root
 * @param visitor
 */
export function walkAST(
  root: ASTNode,
  visitor: (node: ASTNode, depth: number) => void,
  depth: number = 0
): void {
  visitor(root, depth);
  if (root.children) {
    for (const child of root.children) {
      walkAST(child, visitor, depth + 1);
    }
  }
}

/**
 * Walk a raw TreeSitterNode depth-first.
 * @param node
 * @param visitor
 */
export function walkRaw(
  node: TreeSitterNode,
  visitor: (node: TreeSitterNode) => void
): void {
  visitor(node);
  for (const child of node.children) {
    walkRaw(child, visitor);
  }
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

/**
 * Find all ASTNode matching a predicate.
 * @param ast
 * @param predicate
 * @returns
 */
export function findNodes(
  ast: ASTNode,
  predicate: (node: ASTNode) => boolean
): ASTNode[] {
  const results: ASTNode[] = [];
  walkAST(ast, (node) => {
    if (predicate(node)) results.push(node);
  });
  return results;
}

/**
 * Find all TreeSitterNode matching a predicate.
 * @param node
 * @param predicate
 * @returns
 */
export function findRawNodes(
  node: TreeSitterNode,
  predicate: (node: TreeSitterNode) => boolean
): TreeSitterNode[] {
  const results: TreeSitterNode[] = [];
  walkRaw(node, (n) => {
    if (predicate(n)) results.push(n);
  });
  return results;
}

// ---------------------------------------------------------------------------
// Node information
// ---------------------------------------------------------------------------

/**
 * Get the source text for an ASTNode given the full source code.
 */
export function getNodeText(node: ASTNode, sourceCode: string): string {
  return sourceCode.slice(node.range[0], node.range[1]);
}

/**
 * Get a 1-based line and column from an ASTNode's start position.
 */
/**
 * Return 1-based line and column for an ASTNode.
 *
 * toSourceLocation() already converts tree-sitter 0-based positions to 1-based,
 * so no additional +1 compensation is needed here. Adding one would produce
 * 2-based values (a double compensation).
 * @param node
 * @returns
 */
export function getLineAndColumn(node: ASTNode): { line: number; column: number } {
  return {
    line: node.location.start.line,
    column: node.location.start.column,
  };
}

/**
 * Get line and column from a byte position in source.
 * This is a fallback for when you don't have an ASTNode.
 * @param position
 * @param sourceCode
 * @returns
 */
export function positionToLineColumn(
  sourceCode: string,
  position: number
): { line: number; column: number } {
  const lines = sourceCode.slice(0, position).split('\n');
  return { line: lines.length, column: lines[lines.length - 1].length + 1 };
}

// ---------------------------------------------------------------------------
// Type checks (string-based — no SyntaxKind enum)
// ---------------------------------------------------------------------------

const FUNCTION_TYPES = new Set([
  'function_declaration', 'function_expression', 'arrow_function',
  'method_definition', 'generator_function_declaration', 'generator_function',
]);

const CLASS_TYPES = new Set(['class_declaration', 'class']);

const IMPORT_TYPES = new Set(['import_statement', 'import']);

const EXPORT_TYPES = new Set(['export_statement']);

const LOOP_TYPES = new Set([
  'for_statement', 'for_in_statement', 'while_statement', 'do_statement',
]);

const CONDITIONAL_TYPES = new Set([
  'if_statement', 'switch_statement', 'ternary_expression', 'switch_case',
]);

const VARIABLE_TYPES = new Set([
  'variable_declaration', 'variable_declarator', 'lexical_declaration',
]);

/**
 * Whether `node` is any function-like node: function/generator declarations,
 * function and arrow expressions, and method definitions. The single seam
 * analyzers use instead of comparing `node.type` strings directly, so a
 * tree-sitter grammar rename is absorbed here rather than at every call site.
 */
export function isFunctionNode(node: ASTNode): boolean {
  return FUNCTION_TYPES.has(node.type);
}

/** Whether `node` is a class declaration or class expression (tree-sitter `class`). */
export function isClassNode(node: ASTNode): boolean {
  return CLASS_TYPES.has(node.type);
}

/** Whether `node` is an import statement/declaration. */
export function isImportNode(node: ASTNode): boolean {
  return IMPORT_TYPES.has(node.type);
}

/** Whether `node` is one of the four loop kinds: `for`, `for…in`, `while`, `do`. */
export function isLoopNode(node: ASTNode): boolean {
  return LOOP_TYPES.has(node.type);
}

/** Whether `node` branches: `if`, `switch`, ternary expression, or `switch` case. */
export function isConditionalNode(node: ASTNode): boolean {
  return CONDITIONAL_TYPES.has(node.type);
}

/** Whether `node` is a variable declaration/declarator (incl. `let`/`const` lexical declarations). */
export function isVariableNode(node: ASTNode): boolean {
  return VARIABLE_TYPES.has(node.type);
}

// ---------------------------------------------------------------------------
// Modifier helpers
// ---------------------------------------------------------------------------

const MODIFIER_KEYWORDS = new Set([
  'export', 'default', 'async', 'static', 'public', 'private', 'protected',
  'readonly', 'abstract', 'declare',
]);

/**
 * Check if an ASTNode has a specific keyword modifier.
 * In tree-sitter, modifiers appear as anonymous child nodes.
 * @param modifier
 * @param node
 * @returns
 */
export function hasModifier(node: ASTNode, modifier: string): boolean {
  const raw = getRawNode(node);
  if (!raw?.children) return false;

  for (const child of raw.children) {
    if (!child.isNamed && child.type === modifier) return true;
  }
  return false;
}

/**
 * Check if a node is exported.
 * @param node
 * @returns
 */
export function isExported(node: ASTNode): boolean {
  // Check for `export` keyword among the node's own modifiers
  if (hasModifier(node, 'export')) return true;

  // Check if the parent is an export_statement
  const raw = getRawNode(node);
  if (raw?.parent?.type === 'export_statement') return true;

  // Walk up to check for export_statement ancestor
  let p = raw?.parent;
  while (p) {
    if (p.type === 'export_statement') return true;
    p = p.parent;
  }

  return false;
}

/**
 * Check if a node is async.
 */
export function isAsync(node: ASTNode): boolean {
  return hasModifier(node, 'async');
}

// ---------------------------------------------------------------------------
// Node name extraction
// ---------------------------------------------------------------------------

/**
 * Get the name of an ASTNode if it has one.
 * For tree-sitter, looks for a `name` property on the raw node,
 * or finds the first named child that looks like an identifier.
 * @param node
 * @returns
 */
export function getNodeName(node: ASTNode): string | null {
  const raw = getRawNode(node);
  if (!raw) return null;

  // Check for a direct name child
  for (const child of raw.namedChildren) {
    if (child.type === 'identifier' || child.type === 'property_identifier') {
      return child.text;
    }
  }

  // For variable_declarator nodes, the name is the first named child
  if (raw.type === 'variable_declarator') {
    const first = raw.namedChildren[0];
    if (first?.type === 'identifier') return first.text;
  }

  return null;
}

/**
 * Resolve a tree-sitter field name to its backing `ASTNode` child.
 *
 * Field children are always named nodes, so they already appear in
 * `node.children`; the field→child mapping is resolved through the raw node
 * (which never leaves this module), and the matching `ASTNode` is returned so
 * callers can read it via `getNodeText`/`getNodeName` without holding a
 * parser-specific node. Returns `undefined` when the field is absent.
 *
 * @param node The AST node whose field child should be resolved.
 * @param field The tree-sitter field name to look up.
 * @returns The matching `ASTNode` child, or `undefined` when absent.
 */
export function getFieldNode(node: ASTNode, field: string): ASTNode | undefined {
  const raw = getRawNode(node);
  const rawChild = typeof raw?.childForFieldName === 'function'
    ? raw.childForFieldName(field)
    : null;
  if (!rawChild) return undefined;
  // web-tree-sitter returns fresh JS wrappers per access, so match the field
  // child against `node.children` by node id (stable within a tree) rather
  // than object identity.
  const rawChildId = rawChild.id;
  return node.children?.find((c) => getRawNode(c).id === rawChildId);
}

// ---------------------------------------------------------------------------
// Parameter count
// ---------------------------------------------------------------------------

/**
 * Count parameters of a function-like node.
 * @param node
 * @returns
 */
export function getParameterCount(node: ASTNode): number {
  const raw = getRawNode(node);
  if (!raw?.namedChildren) return 0;

  for (const child of raw.namedChildren) {
    if (child.type === 'formal_parameters') {
      return child.namedChildren.filter(
        (c: TreeSitterNode) => c.type === 'required_parameter' || c.type === 'optional_parameter'
      ).length;
    }
  }

  return 0;
}

// ---------------------------------------------------------------------------
// Complexity
// ---------------------------------------------------------------------------

/**
 * Node types that contribute one decision point each to cyclomatic complexity.
 * This set is deliberately distinct from `LOOP_TYPES`/`CONDITIONAL_TYPES` (the
 * "is this node a loop/conditional" predicates): a `switch_statement` is a
 * conditional *shape*, but its decision points are its `switch_case` children —
 * counting both the `switch_statement` and each `switch_case` double-counts the
 * switch. It matches the TypeScript adapter's `calculateCyclomaticComplexity`
 * (the `getComplexity` path `solid/method-complexity` reads), so the code-index
 * and rule paths agree on the same function.
 */
const COMPLEXITY_TYPES = new Set([
  'if_statement',
  'for_statement',
  'for_in_statement',
  'while_statement',
  'do_statement',
  'switch_case',
  'ternary_expression',
  'catch_clause',
  // Go's case clauses (expression, type and select switches): each is a
  // branch, as TypeScript's `switch_case` is.
  'expression_case',
  'type_case',
  'communication_case',
]);

/**
 * Calculate cyclomatic complexity by counting decision points.
 * @param node
 * @returns
 */
export function calculateComplexity(node: ASTNode): number {
  let complexity = 1;

  // Walk the tree-sitter subtree
  const raw = getRawNode(node);

  function count(node: TreeSitterNode): void {
    if (COMPLEXITY_TYPES.has(node.type)) {
      complexity++;
    }
    // Logical operators (&&, ||) add complexity
    if (node.type === '&&' || node.type === '||') {
      complexity++;
    }
    for (const child of node.children) {
      count(child);
    }
  }

  // Start from the function body if possible
  const body = raw.namedChildren.find((c: TreeSitterNode) => c.type === 'statement_block');
  if (body) {
    count(body);
  } else {
    count(raw);
  }

  return complexity;
}

// ---------------------------------------------------------------------------
// Body text extraction
// ---------------------------------------------------------------------------

/**
 * Get the body text of a function-like node.
 * @param node
 * @param sourceCode
 * @returns
 */
export function getFunctionBody(node: ASTNode, sourceCode: string): string | undefined {
  const raw = getRawNode(node);
  if (!raw) return undefined;

  // TypeScript's function body is a statement_block; Go's is a block.
  const body = raw.namedChildren.find((c: TreeSitterNode) =>
    c.type === 'statement_block' || c.type === 'block'
  );
  if (body) {
    return sourceCode.slice(body.startIndex, body.endIndex);
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Import extraction (synchronous convenience)
// ---------------------------------------------------------------------------

/**
 * Extract import info from source content.
 * Uses tree-sitter directly to find import statements.
 * @param content
 * @param filePath
 * @returns
 */
export function extractImports(
  filePath: string,
  content: string
): Array<{
  moduleSpecifier: string;
  importedNames: string[];
  isDefaultImport: boolean;
  isNamespaceImport: boolean;
  line: number;
}> {
  assertInitialized();
  const results: ReturnType<typeof extractImports> = [];

  const ast = parseFile(filePath, content);
  if (!ast) return results;

  // Find import_statement nodes
  const importNodes = findNodes(ast.root, (n) => n.type === 'import_statement');

  for (const imp of importNodes) {
    const raw = getRawNode(imp);
    const moduleSpecifier = extractModuleSpecifier(raw);

    // Get import clause
    const importClause = raw.namedChildren.find((c: TreeSitterNode) =>
      c.type === 'import_clause'
    );
    const { importedNames, isDefault, isNamespace } = importClause
      ? extractImportClause(importClause)
      : { importedNames: [], isDefault: false, isNamespace: false };

    results.push({
      moduleSpecifier,
      importedNames,
      isDefaultImport: isDefault,
      isNamespaceImport: isNamespace,
      line: raw.startPosition.row + 1,
    });
  }

  return results;
}

/**
 * Extract the module specifier (the string argument) from an import node.
 */
function extractModuleSpecifier(raw: TreeSitterNode): string {
  const stringNodes = raw.namedChildren.filter((c: TreeSitterNode) => c.type === 'string');
  return stringNodes.length > 0
    ? stringNodes[0].text.replace(/^["']|["']$/g, '')
    : '';
}

/**
 * Extract imported names and default/namespace flags from an import clause.
 */
function extractImportClause(importClause: TreeSitterNode): {
  importedNames: string[];
  isDefault: boolean;
  isNamespace: boolean;
} {
  const importedNames: string[] = [];
  let isDefault = false;
  let isNamespace = false;

  for (const child of importClause.namedChildren) {
    if (child.type === 'identifier') {
      importedNames.push(child.text);
      isDefault = true;
    } else if (child.type === 'namespace_import') {
      const ident = child.namedChildren.find((c: TreeSitterNode) => c.type === 'identifier');
      if (ident) {
        importedNames.push(ident.text);
        isNamespace = true;
      }
    } else if (child.type === 'named_imports') {
      for (const spec of child.namedChildren) {
        if (spec.type === 'import_specifier') {
          const name = spec.namedChildren.find((c: TreeSitterNode) => c.type === 'identifier');
          if (name) importedNames.push(name.text);
        }
      }
    }
  }

  return { importedNames, isDefault, isNamespace };
}
