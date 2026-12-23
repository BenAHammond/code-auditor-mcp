/**
 * CSS/SCSS language adapter using tree-sitter-css and tree-sitter-scss WASM parsers.
 *
 * CSS and SCSS files have no functions, classes, imports, or exports —
 * those methods return empty arrays. The adapter exists to enable AST-based
 * style declaration extraction for the style intelligence system (Spec 10).
 *
 * .css files are parsed with tree-sitter-css; .scss files are parsed with
 * tree-sitter-scss. The SCSS grammar extends the CSS grammar and preserves
 * the same node type names (rule_set, declaration, class_name, class_selector,
 * selectors, block).
 *
 * The class is split across a small inheritance chain (Spec-33
 * interface-segregation): each link contributes a cohesive slice of the
 * adapter so no single class exceeds the SOLID class-size threshold.
 */

import { matchesNodePattern } from '../nodePattern.js';
import type { Node as TreeSitterNode } from 'web-tree-sitter';
import { getParser, parseWithRecovery } from './parser.js';
import { toASTNode, toSourceLocation } from './converter.js';
import { getRawNode } from './rawNode.js';
import type {
  AST,
  ASTNode,
  ClassInfo,
  ExportInfo,
  FunctionInfo,
  ImportInfo,
  InterfaceInfo,
  LanguageAdapter,
  NodePattern,
  ParameterInfo,
  ParseError,
  PropertyInfo,
  SourceLocation,
  LoopShape,
  CallTarget,
  MemberAccess,
  DeclaredValue,
  ForEachParts,
  BinaryParts,
  ConditionalParts,
  DeclaredBinding,
} from '../types.js';
import { NOT_A_LOOP } from '../types.js';

// ---------------------------------------------------------------------------
// Source code storage
// ---------------------------------------------------------------------------

const sourceCodeMap = new WeakMap<AST, string>();

// ---------------------------------------------------------------------------
// Parsing slice
// ---------------------------------------------------------------------------

class CssParserCore {
  readonly name = 'css';
  readonly fileExtensions = ['.css', '.scss'];

  // -- File detection -------------------------------------------------------

  supportsFile(filePath: string): boolean {
    return filePath.endsWith('.css') || filePath.endsWith('.scss');
  }

  // -- Parsing --------------------------------------------------------------

  async parse(filePath: string, content: string): Promise<AST> {
    const isScss = filePath.endsWith('.scss');
    const lang = isScss ? 'scss' : 'css';
    const tree = await parseWithRecovery(lang, false, content);
    if (!tree) throw new Error(`Failed to parse ${lang.toUpperCase()} file: ${filePath}`);

    const errors: ParseError[] = [];
    this.collectErrors(tree.rootNode, errors);

    const root = toASTNode(tree.rootNode, undefined, lang);

    const ast: AST = {
      root,
      language: lang,
      filePath,
      errors,
      dispose: () => tree.delete(),
    };

    sourceCodeMap.set(ast, content);
    return ast;
  }

  private collectErrors(node: TreeSitterNode, errors: ParseError[]): void {
    if (node.type === 'ERROR' || node.isError) {
      errors.push({
        message: `Parse error near "${node.text.slice(0, 50)}"`,
        location: toSourceLocation(node),
        severity: 'error',
      });
    }
    for (const child of node.children) {
      this.collectErrors(child, errors);
    }
  }
}

// ---------------------------------------------------------------------------
// AST navigation + node information slice
// ---------------------------------------------------------------------------

class CssAstSupport extends CssParserCore {
  // -- AST Navigation -------------------------------------------------------

  findNodes(ast: AST, pattern: NodePattern): ASTNode[] {
    const results: ASTNode[] = [];
    this.walk(ast.root, (node) => {
      if (this.matchesPattern(node, pattern)) {
        results.push(node);
      }
    });
    return results;
  }

  getParent(node: ASTNode): ASTNode | null {
    return node.parent ?? null;
  }

  getChildren(node: ASTNode): ASTNode[] {
    return node.children ?? [];
  }

  // -- Node Information -----------------------------------------------------

  getNodeType(node: ASTNode): string {
    return node.type;
  }

  getNodeText(node: ASTNode, sourceCode: string): string {
    return sourceCode.slice(node.range[0], node.range[1]);
  }

  getNodeName(node: ASTNode): string | null {
    const n = getRawNode(node);

    // CSS rule sets don't have named children in the tree-sitter sense,
    // but we can extract meaningful names for certain node types.
    switch (n.type) {
      case 'at_rule': {
        // @media, @supports, @keyframes, etc. — the keyword child has the name
        const keyword = n.childForFieldName?.('keyword');
        if (keyword) return `@${keyword.text}`;
        return null;
      }
      case 'declaration': {
        // property: value — extract the property name
        const prop = n.childForFieldName?.('property');
        if (prop) return prop.text;
        return null;
      }
      case 'class_name':
      case 'id_name':
      case 'tag_name':
      case 'feature_name':
      case 'keyframes_name':
        return n.text;
      default:
        return null;
    }
  }

  private walk(node: ASTNode, visitor: (node: ASTNode) => void): void {
    visitor(node);
    if (node.children) {
      for (const child of node.children) {
        this.walk(child, visitor);
      }
    }
  }

  private matchesPattern(node: ASTNode, pattern: NodePattern): boolean {
    return matchesNodePattern(node, pattern, (n) => this.getNodeName(n));
  }
}

// ---------------------------------------------------------------------------
// Extraction + predicates slice (all stubs for CSS/SCSS)
// ---------------------------------------------------------------------------

/** The syntax-shape and declaration primitives (calls, members, strings, imports, declared names): CSS/SCSS has none of these. */
class CssShapeSupport extends CssAstSupport {
  /** CSS has no calls with arguments. @returns Nothing. */
  callArguments(_call: ASTNode): readonly ASTNode[] {
    return [];
  }

  /** CSS has no code calls. @returns Null. */
  callTarget(_call: ASTNode): CallTarget | null {
    return null;
  }

  /** CSS has no member accesses. @returns Null. */
  memberAccess(_node: ASTNode): MemberAccess | null {
    return null;
  }

  /** CSS declares no code names. @returns An empty list. */
  declaredValues(_node: ASTNode): DeclaredValue[] {
    return [];
  }

  /** CSS has no expression groupings. @returns null. */
  groupedExpression(_node: ASTNode): ASTNode | null {
    return null;
  }

  /** CSS has no await. @returns null. */
  awaitedExpression(_node: ASTNode): ASTNode | null {
    return null;
  }

  /** CSS has no index access. @returns null. */
  indexedObject(_node: ASTNode): ASTNode | null {
    return null;
  }

  /** CSS has no loops. @returns null. */
  forEachParts(_loop: ASTNode): ForEachParts | null {
    return null;
  }

  /** CSS has no functions of its own. @returns false. */
  isFunctionBoundary(_node: ASTNode): boolean {
    return false;
  }

  /** CSS has no variables to assign. @returns null. */
  assignedValues(_node: ASTNode): ASTNode[] | null {
    return null;
  }

  /** CSS has no binary operations the readers read. @returns null. */
  binaryParts(_node: ASTNode): BinaryParts | null {
    return null;
  }

  /** CSS has no conditional expressions. @returns null. */
  conditionalParts(_node: ASTNode): ConditionalParts | null {
    return null;
  }

  /** CSS strings are declaration values, not code literals; readers never ask. @returns Null. */
  literalStringValue(_node: ASTNode): string | null {
    return null;
  }

  /** CSS has no template literals. @returns false. */
  isTemplateLiteral(_node: ASTNode): boolean {
    return false;
  }

  /** CSS has no constructions. @returns Null. */
  constructedType(_node: ASTNode): ASTNode | null {
    return null;
  }

  objectKeys(_node: ASTNode): string[] | null {
    return null;
  }

  namespaceBindings(_root: ASTNode): ReadonlySet<string> {
    return new Set();
  }

  /** CSS has no name references in the seam's sense. @returns false. */
  isIdentifier(_node: ASTNode): boolean {
    return false;
  }

  /** CSS has no enclosing object. @returns false. */
  isSelfReference(_node: ASTNode): boolean {
    return false;
  }

  /** CSS declares no code names. @returns Nothing. */
  declaredBindings(_ast: AST, _sourceCode: string): readonly DeclaredBinding[] {
    return [];
  }
}

class CssLanguageSupport extends CssShapeSupport {
  // -- Language-Specific Extraction -----------------------------------------
  // CSS/SCSS has no functions, classes, imports, or exports.

  extractFunctions(_ast: AST): FunctionInfo[] {
    return [];
  }

  extractClasses(_ast: AST): ClassInfo[] {
    return [];
  }

  extractImports(_ast: AST): ImportInfo[] {
    return [];
  }

  extractExports(_ast: AST): ExportInfo[] {
    return [];
  }

  // -- Pattern Matching Helpers ---------------------------------------------
  // CSS/SCSS has none of these programming-language constructs.

  isClass(_node: ASTNode): boolean {
    return false;
  }

  isFunction(_node: ASTNode): boolean {
    return false;
  }

  isMethod(_node: ASTNode): boolean {
    return false;
  }

  isLoop(_node: ASTNode): boolean {
    return false;
  }

  /** CSS has no loops. @returns The not-a-loop shape. */
  describeLoop(_node: ASTNode): LoopShape {
    return NOT_A_LOOP;
  }

  isStringLiteral(node: ASTNode): boolean {
    return node.type === 'string_value';
  }

  isCountedLiteralPosition(_literal: ASTNode): boolean {
    return true;
  }

  isVariableDeclaration(_node: ASTNode): boolean {
    return false;
  }

  // -- Advanced Features ----------------------------------------------------

  getDocumentation(_node: ASTNode): string | null {
    // CSS/SCSS uses comments, but they're not attached to any particular node
    // in a way that maps cleanly to "documentation for this node".
    return null;
  }
}

// ---------------------------------------------------------------------------
// Adapter (composes the slices above)
// ---------------------------------------------------------------------------

/**
 * Tree sitter css adapter.
 */
export class TreeSitterCssAdapter extends CssLanguageSupport implements LanguageAdapter {
  // -- Advanced Features (cont.) --------------------------------------------

  /**
   * Get complexity.
   */
  getComplexity(_node: ASTNode): number {
    return 0;
  }

  // -- Optional: Interfaces -------------------------------------------------

  /**
   * Extract interfaces.
   */
  extractInterfaces(_ast: AST): InterfaceInfo[] {
    return [];
  }
}
