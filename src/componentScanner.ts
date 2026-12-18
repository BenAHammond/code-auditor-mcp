/**
 * React Component Scanner Module
 * Scans TypeScript/JavaScript files for React components and extracts metadata
 *
 * ## Migration: TypeScript Compiler API → tree-sitter
 *
 * All `ts.Node`/`ts.SourceFile`/`ts.SyntaxKind`/`ts.createProgram` usage replaced with
 * tree-sitter `ASTNode` and adapterBridge utilities. `import * as ts from 'typescript'` removed.
 * TypeChecker-based prop extraction is a documented capability regression (plan Step 2.5).
 */

import { ComponentMetadata, FunctionMetadata, JsxElementDetail, JsxAttributeDetail } from './types.js';
import {
  isReactComponent,
  detectComponentType,
  getComponentName,
  extractHooks,
  extractPropTypes,
  extractComponentImports,
  isFunctionalComponent,
  isClassComponent,
  isBuiltInHook
} from './utils/reactDetection.js';
import { parseFile, walkAST, isExported, getLineAndColumn, hasModifier, getNodeText } from './languages/adapterBridge.js';
import type { AST, ASTNode } from './languages/types.js';
import { readFile } from 'fs/promises';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Find the first child of a given type. */
function findChildOfType(node: ASTNode, type: string): ASTNode | undefined {
  return node.children?.find(c => c.type === type);
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Configuration options for component scanning
 */
export interface ComponentScannerOptions {
  includeTests?: boolean;
  includeStories?: boolean;
  extractProps?: boolean;
  extractHooks?: boolean;
  extractImports?: boolean;
  detectComplexity?: boolean;
}

const DEFAULT_OPTIONS: ComponentScannerOptions = {
  includeTests: false,
  includeStories: false,
  extractProps: true,
  extractHooks: true,
  extractImports: true,
  detectComplexity: true
};

/**
 * Result of scanning a file for components
 */
export interface ComponentScanResult {
  filePath: string;
  components: ComponentMetadata[];
  imports: ComponentImport[];
  fileHash?: string;
  parseErrors?: string[];
}

/**
 * Scanner state for tracking context during traversal
 */
interface ScannerState {
  currentFile: string;
  components: ComponentMetadata[];
  imports: ComponentImport[];
  errors: string[];
}

/**
 * Component import information
 */
interface ComponentImport {
  name: string;
  path: string;
  isDefault: boolean;
}

// ---------------------------------------------------------------------------
// File scanning
// ---------------------------------------------------------------------------

/**
 * Scan an already-parsed file for React components.
 *
 * This is the scan body split out of {@link scanFile} so the phase model's
 * `react-component` producer can scan a `ParsedFile` it already holds — without
 * re-reading from disk or re-parsing. `ast` is the tree-sitter parse (`ast.root`
 * is the node the walk starts from); `content` is the source the node text is
 * sliced from; `filePath` stamps every component's identity. The phase producer
 * always passes `extractHooks: true` (the legacy visitor tied it to
 * `checkHooksRules`, but the `hooks-naming` rule gates on that flag itself, so
 * the extraction has no effect on findings).
 *
 * @param ast - Tree-sitter parse of the file (`ast.root` is the walk start).
 * @param content - Source text the node text is sliced from.
 * @param filePath - File path stamped onto every scanned component.
 * @param options - Scanner options (extract hooks/props/imports, complexity, etc.).
 * @returns Scan result with components, imports, and any parse errors.
 */
export function scanParsedFile(
  ast: AST,
  content: string,
  filePath: string,
  options: ComponentScannerOptions = DEFAULT_OPTIONS
): ComponentScanResult {
  const root = ast.root;
  const state: ScannerState = {
    currentFile: filePath,
    components: [],
    imports: [],
    errors: []
  };

  // Extract component imports if requested
  if (options.extractImports) {
    state.imports = extractComponentImports(root, content);
  }

  // Pre-scan: find function declarations that use built-in hooks
  // without starting with 'use' — these are hooks-naming violations
  // when called inside components.
  const hookUsingFunctions = options.extractHooks ? findHookUsingFunctions(root, content) : new Set<string>();

  // Walk the AST and scan for React components
  // walkAST visits every node recursively — no manual recursion needed
  walkAST(root, (node) => {
    if (!isReactComponent(node, content)) return;

    const componentType = detectComponentType(node, content);
    if (!componentType) return;

    const componentName = getComponentName(node, content);

    // Skip test/story components if configured
    if (!options.includeTests && componentName.includes('Test')) return;
    if (!options.includeStories && componentName.includes('Story')) return;

    // Skip anonymous components — these are arrow callbacks in .map() / .filter()
    // that return JSX and get misdetected as functional components.
    if (componentName === 'AnonymousComponent') return;

    // getLineAndColumn returns 1-based via toSourceLocation — no compensation needed.
    const { line } = getLineAndColumn(node);
    const endLine = node.location?.end?.line ?? line;

    const component: ComponentMetadata = {
      name: componentName,
      filePath: state.currentFile,
      lineNumber: line,
      startLine: line,
      endLine: endLine,
      entityType: 'component',
      componentType,
      dependencies: [], // Will be populated later from imports
      purpose: `React ${componentType} component`,
      context: extractComponentContext(node, content),
      isExported: isComponentExported(node),
      body: getNodeText(node, content)
    };

    // Extract hooks if functional component
    if (options.extractHooks && (componentType === 'functional' || componentType === 'memo' || componentType === 'forwardRef')) {
      component.hooks = extractHooks(node, content, hookUsingFunctions.size > 0 ? hookUsingFunctions : undefined);
    }

    // Extract props (tree-sitter: no TypeChecker — capability regression per plan Step 2.5)
    if (options.extractProps) {
      component.props = extractPropTypes(node, content);
    }

    // Extract JSX elements used
    component.jsxElements = extractJSXElements(node, content);
    component.jsxElementDetails = extractJSXElementDetails(node, content);

    // Calculate complexity if requested
    if (options.detectComplexity) {
      component.complexity = calculateComponentComplexity(node, content);
    }

    // Check for error boundary (class components)
    if (componentType === 'class') {
      component.hasErrorBoundary = hasErrorBoundaryMethods(node, content);
    }

    state.components.push(component);
  });

  return {
    filePath,
    components: state.components,
    imports: state.imports,
    fileHash: undefined, // TODO: implement file hash calculation
    parseErrors: state.errors.length > 0 ? state.errors : undefined
  };
}

/**
 * Scan a single file for React components
 *
 * @param filePath - Path to the file to read, parse, and scan.
 * @param options - Scanner options forwarded to {@link scanParsedFile}.
 * @returns Scan result (or an error-carrying result when read/parse fails).
 */
export async function scanFile(
  filePath: string,
  options: ComponentScannerOptions = DEFAULT_OPTIONS
): Promise<ComponentScanResult> {
  try {
    // Read file content and parse via tree-sitter
    const content = await readFile(filePath, 'utf-8');
    const ast = parseFile(filePath, content);

    if (!ast) {
      return {
        filePath,
        components: [],
        imports: [],
        parseErrors: ['Failed to parse file']
      };
    }

    return scanParsedFile(ast, content, filePath, options);
  } catch (error) {
    return {
      filePath,
      components: [],
      imports: [],
      parseErrors: [`Scan error: ${error instanceof Error ? error.message : String(error)}`]
    };
  }
}

/**
 * Scan multiple files for React components
 *
 * @param filePaths - Paths of files to scan sequentially.
 * @param options - Scanner options forwarded to each file.
 * @param progressCallback - Optional callback invoked with (current, total) progress.
 * @returns Scan results in input order.
 */
export async function scanFiles(
  filePaths: string[],
  options: ComponentScannerOptions = DEFAULT_OPTIONS,
  progressCallback?: (current: number, total: number) => void
): Promise<ComponentScanResult[]> {
  const results: ComponentScanResult[] = [];

  for (let i = 0; i < filePaths.length; i++) {
    if (progressCallback) {
      progressCallback(i + 1, filePaths.length);
    }

    const result = await scanFile(filePaths[i], options);
    results.push(result);
  }

  return results;
}

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/**
 * Extract context information about the component
 */
function extractComponentContext(node: ASTNode, sourceText: string): string {
  const { line } = getLineAndColumn(node);
  const endLine = node.location?.end?.line ?? line;
  const allLines = sourceText.split('\n');

  const contextLines: string[] = [];
  // Get up to 3 lines before the component for context
  for (let i = Math.max(0, line - 3); i < line; i++) {
    const textLine = allLines[i]?.trim();
    if (textLine && !textLine.startsWith('//') && !textLine.startsWith('/*')) {
      contextLines.push(textLine);
    }
  }

  // Also include first ~5 lines of the component body so accessibility and
  // performance checks can find patterns inside the component (e.g. <div onClick=...).
  const bodyStart = line;   // declaration line itself
  const bodyEnd = Math.min(endLine, bodyStart + 6); // declaration + up to 5 body lines
  for (let i = bodyStart; i <= bodyEnd && i < allLines.length; i++) {
    const textLine = allLines[i]?.trim();
    if (textLine) {
      contextLines.push(textLine);
    }
  }

  return contextLines.join(' ').substring(0, 500);
}

/**
 * Check if component is exported: an export modifier on the node, or an
 * enclosing export statement.
 * @param node - The component's declaration node.
 * @returns True when the component is exported.
 */
export function isComponentExported(node: ASTNode): boolean {
  // Check for export modifier on the node itself
  if (isExported(node)) {
    return true;
  }

  // Check if parent is an export statement
  let parent = node.parent;
  while (parent) {
    if (parent.type === 'export_statement') {
      return true;
    }
    parent = parent.parent;
  }

  return false;
}

/**
 * Extract JSX elements used within a component.
 * @param node - The component's node.
 * @param content - The file's source text.
 * @returns The distinct tag names (identifiers and member expressions) it renders.
 */
export function extractJSXElements(node: ASTNode, content: string): string[] {
  const elements = new Set<string>();

  walkAST(node, (child) => {
    if (child.type === 'jsx_element') {
      const openTag = findChildOfType(child, 'jsx_opening_element');
      if (openTag) {
        const tagNameNode = openTag.children?.find(c =>
          c.type === 'identifier' || c.type === 'member_expression');
        if (tagNameNode) {
          elements.add(getNodeText(tagNameNode, content));
        }
      }
    } else if (child.type === 'jsx_self_closing_element') {
      const tagNameNode = child.children?.find(c =>
        c.type === 'identifier' || c.type === 'member_expression');
      if (tagNameNode) {
        elements.add(getNodeText(tagNameNode, content));
      }
    }
  });

  return Array.from(elements);
}

/**
 * Extract structured JSX element details — tag name, opening-tag line, and
 * attributes — from a component's AST. Because this reads tree-sitter
 * `jsx_element` / `jsx_self_closing_element` nodes (never `comment` nodes),
 * JSX text inside a comment or string literal is not present, and every entry
 * carries its own 1-based source line for per-element anchoring.
 */
function extractJSXElementDetails(node: ASTNode, content: string): JsxElementDetail[] {
  const details: JsxElementDetail[] = [];

  walkAST(node, (child) => {
    if (child.type !== 'jsx_element' && child.type !== 'jsx_self_closing_element') return;

    // For a paired element the tag + attributes live on the opening element;
    // a self-closing element carries them directly.
    const opening = child.type === 'jsx_element'
      ? findChildOfType(child, 'jsx_opening_element')
      : child;
    if (!opening) return;

    const tagNameNode = opening.children?.find(c =>
      c.type === 'identifier' || c.type === 'member_expression');
    if (!tagNameNode) return;

    const attributes = (opening.children ?? [])
      .filter(c => c.type === 'jsx_attribute')
      .map(attr => extractJsxAttributeDetail(attr, content));

    details.push({
      tagName: getNodeText(tagNameNode, content),
      line: opening.location.start.line,
      attributes,
    });
  });

  return details;
}

/** Extract a single `jsx_attribute` into name + line + value shape. */
function extractJsxAttributeDetail(attr: ASTNode, content: string): JsxAttributeDetail {
  const nameNode = attr.children?.find(c =>
    c.type === 'property_identifier' || c.type === 'identifier');
  const name = nameNode ? getNodeText(nameNode, content) : '';

  const valueNode = attr.children?.find(c =>
    c.type === 'string' || c.type === 'jsx_expression');

  let valueKind: JsxAttributeDetail['valueKind'] = 'none';
  if (valueNode?.type === 'string') {
    valueKind = 'string';
  } else if (valueNode?.type === 'jsx_expression') {
    // Skip the surrounding `{` / `}` tokens if the grammar exposes them, then
    // classify by the expression's root node type.
    const expr = valueNode.children?.find(c => c.type !== '{' && c.type !== '}');
    if (!expr) {
      valueKind = 'other';
    } else if (expr.type === 'arrow_function') {
      valueKind = 'arrow';
    } else if (expr.type === 'function_expression') {
      valueKind = 'function';
    } else if (expr.type === 'identifier') {
      valueKind = 'identifier';
    } else {
      valueKind = 'other';
    }
  }

  return { name, line: attr.location.start.line, valueKind };
}

/**
 * Scan the full file AST for function declarations whose body contains
 * built-in React hook calls but whose name does NOT start with 'use'.
 * Returns their names so checkHooksRules can flag calls to them as
 * hooks-naming violations.
 */
function findHookUsingFunctions(root: ASTNode, content: string): Set<string> {
  const hookUsingFns = new Set<string>();

  walkAST(root, (node) => {
    if (node.type !== 'function_declaration') return;
    const nameNode = findChildOfType(node, 'identifier');
    if (!nameNode) return;
    const name = getNodeText(nameNode, content);
    // Already properly named — skip
    if (name.startsWith('use')) return;

    // Check if the function body calls any built-in hook
    let callsHook = false;
    walkAST(node, (inner) => {
      if (callsHook) return; // early exit
      if (inner.type !== 'call_expression') return;
      const callee = inner.children?.[0];
      if (!callee) return;

      // Direct import: useState(), useEffect(), etc.
      if (callee.type === 'identifier' && isBuiltInHook(getNodeText(callee, content))) {
        callsHook = true;
      }
      // React.useState, React.useEffect, etc.
      // tree-sitter: member_expression = [identifier, '.', property_identifier]
      else if (callee.type === 'member_expression') {
        const object = callee.children?.[0];
        const property = callee.children?.find(c => c.type === 'property_identifier');
        if (object && property &&
            object.type === 'identifier' && getNodeText(object, content) === 'React' &&
            isBuiltInHook(getNodeText(property, content))) {
          callsHook = true;
        }
      }
    });

    if (callsHook) {
      hookUsingFns.add(name);
    }
  });

  return hookUsingFns;
}

/**
 * Calculate component complexity based on various factors
 */
function calculateComponentComplexity(node: ASTNode, content: string): number {
  let complexity = 1; // Base complexity

  walkAST(node, (child) => {
    // Control flow statements
    if (child.type === 'if_statement' || child.type === 'ternary_expression') {
      complexity++;
    } else if (child.type === 'for_statement' || child.type === 'for_in_statement' ||
               child.type === 'while_statement') {
      complexity += 2;
    } else if (child.type === 'switch_statement') {
      // Count switch_case children in switch body
      const body = findChildOfType(child, 'switch_body');
      if (body) {
        const cases = body.children?.filter(c =>
          c.type === 'switch_case' || c.type === 'switch_default') ?? [];
        complexity += cases.length;
      }
    }

    // Callbacks and event handlers
    if (child.type === 'call_expression') {
      const expr = child.children?.[0];
      if (expr?.type === 'member_expression') {
        const propNode = expr.children?.[expr.children.length - 1];
        if (propNode && getNodeText(propNode, content) === 'map') {
          complexity++;
        }
      }
    }
  });

  return complexity;
}

/**
 * Check if class component has error boundary methods
 */
function hasErrorBoundaryMethods(node: ASTNode, content: string): boolean {
  if (node.type !== 'class_declaration') return false;

  const errorBoundaryMethods = ['componentDidCatch', 'getDerivedStateFromError'];
  const methodNames = new Set<string>();

  const classBody = findChildOfType(node, 'class_body');
  for (const member of classBody?.children ?? []) {
    if (member.type !== 'method_definition') continue;
    // tree-sitter-typescript names class methods with a `property_identifier`
    // (not `identifier`), and private methods with `private_property_identifier`.
    const nameNode =
      findChildOfType(member, 'property_identifier') ??
      findChildOfType(member, 'private_property_identifier') ??
      findChildOfType(member, 'identifier');
    if (nameNode) {
      methodNames.add(getNodeText(nameNode, content));
    }
  }

  return errorBoundaryMethods.some(method => methodNames.has(method));
}

// ---------------------------------------------------------------------------
// Dependency tree & conversion
// ---------------------------------------------------------------------------

/**
 * Create a component dependency tree from scan results
 *
 * @param scanResults - Scan results whose component JSX usage defines the edges.
 * @returns Map of component name to the set of imported component names it uses.
 */
export function buildComponentTree(scanResults: ComponentScanResult[]): Map<string, Set<string>> {
  const tree = new Map<string, Set<string>>();

  // Build a map of component name to file path
  const componentToFile = new Map<string, string>();
  for (const result of scanResults) {
    for (const component of result.components) {
      componentToFile.set(component.name, result.filePath);
    }
  }

  // Build dependency relationships
  for (const result of scanResults) {
    for (const component of result.components) {
      const dependencies = new Set<string>();

      // Find components used in JSX
      if (component.jsxElements) {
        for (const element of component.jsxElements) {
          // Skip HTML elements
          if (element[0] === element[0].toLowerCase()) continue;

          // Check if it's an imported component
          const importedComponent = result.imports.find(imp => imp.name === element);
          if (importedComponent) {
            dependencies.add(element);
          }
        }
      }

      tree.set(component.name, dependencies);
    }
  }

  return tree;
}

/**
 * Convert component metadata to function metadata for indexing
 *
 * @param component - Component metadata to convert.
 * @returns Function metadata with component-specific fields moved into `metadata`.
 */
export function componentToFunctionMetadata(component: ComponentMetadata): FunctionMetadata {
  const { entityType, componentType, props, hooks, jsxElements, imports, hasErrorBoundary, isExported, ...base } = component;

  return {
    ...base,
    metadata: {
      entityType,
      componentType,
      props,
      hooks,
      jsxElements,
      imports,
      hasErrorBoundary,
      isExported
    }
  };
}
