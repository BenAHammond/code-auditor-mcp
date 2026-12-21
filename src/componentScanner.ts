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

import { ComponentMetadata, FunctionMetadata } from './types.js';
import { parseFile, isExported } from './languages/adapterBridge.js';
import { readFile } from 'fs/promises';
import { scanParsedFile, DEFAULT_OPTIONS } from './languages/readers/reactComponentScan.js';
import type { ComponentScannerOptions, ComponentScanResult } from './languages/readers/reactComponentScan.js';
export { scanParsedFile, isComponentExported, extractJSXElements } from './languages/readers/reactComponentScan.js';
export type { ComponentScannerOptions, ComponentScanResult } from './languages/readers/reactComponentScan.js';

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
