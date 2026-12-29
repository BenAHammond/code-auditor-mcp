/**
 * Functional utilities for analyzer development
 * These replace the BaseAnalyzer class with composable functions
 */

import type { AST, ASTNode } from '../languages/types.js';
import * as fs from 'fs/promises';
import { Violation, AnalyzerResult, SeverityLevel, SEVERITY_RANK } from '../types.js';
import { makeVisitorStatus } from '../pipeline.js';
import {
  walkAST,
  parseFile,
  getLineAndColumn as bridgeGetLineAndColumn,
} from '../languages/adapterBridge.js';

/**
 * File analyzer function - processes a single file
 */
export type FileAnalyzerFunction = (
  filePath: string,
  ast: AST,
  config: any,
  sourceCode?: string
) => Promise<Violation[]> | Violation[];

/**
 * Progress reporter function
 */
export type ProgressReporter = (current: number, total: number, file: string) => void;

/**
 * Bundled optional inputs for processFiles: `config` and the progress reporter
 * travel together so the exported signature stays under the parameter cap.
 */
export interface ProcessFilesOptions {
  config?: any;
  progressReporter?: ProgressReporter;
}

/**
 * Standard file processing function
 * Handles file reading, parsing, error handling, and progress reporting
 * @param files
 * @param analyzeFile
 * @param analyzerName
 * @param options
 * @returns
 */
export async function processFiles(
  files: string[],
  analyzeFile: FileAnalyzerFunction,
  analyzerName: string,
  options: ProcessFilesOptions = {}
): Promise<AnalyzerResult> {
  const { config = {}, progressReporter } = options;
  const violations: Violation[] = [];
  const errors: Array<{ file: string; error: string }> = [];
  let processedFiles = 0;
  const startTime = Date.now();

  for (const file of files) {
    // Report progress
    if (progressReporter) {
      progressReporter(processedFiles, files.length, file);
    }

    const outcome = await processOneFile(file, analyzeFile, config);
    violations.push(...outcome.violations);
    if (outcome.error) {
      errors.push(outcome.error);
    }
    if (outcome.processed) {
      processedFiles++;
    }
  }

  const result: AnalyzerResult = {
    violations,
    status: makeVisitorStatus(processedFiles),
    executionTime: Date.now() - startTime,
    analyzerName
  };

  if (errors.length > 0) {
    result.errors = errors;
  }

  return result;
}

/**
 * Read, parse, and run the analyzer over a single file. Failures are captured
 * as an `error` entry rather than thrown so one bad file never aborts the run.
 */
async function processOneFile(
  file: string,
  analyzeFile: FileAnalyzerFunction,
  config: any
): Promise<{ violations: Violation[]; error?: { file: string; error: string }; processed: boolean }> {
  try {
    // Read the file and parse it with whichever adapter the registry picks for it.
    const content = await fs.readFile(file, 'utf-8');
    const ast = parseFile(file, content);
    if (!ast) throw new Error(`Unsupported file type: ${file}`);
    if (ast.errors.length > 0) {
      throw new Error(`Parse errors: ${ast.errors.map(e => e.message).join(', ')}`);
    }

    // Run analyzer-specific logic (pass source code for text extraction)
    const fileViolations = await analyzeFile(file, ast, config, content);
    return { violations: fileViolations, processed: true };
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error(`Error analyzing ${file}:`, error);
    return { violations: [], error: { file, error: errorMessage }, processed: false };
  }
}

/**
 * Create a violation object with defaults
 * @param data
 * @returns
 */
export function createViolation(
  data: Violation
): Violation {
  return data;
}

/**
 * Get line and column from an ASTNode
 * @param node
 * @returns
 */
export function getNodePosition(
  node: ASTNode
): { line: number; column: number } {
  const loc = bridgeGetLineAndColumn(node);
  return { line: loc.line, column: loc.column };
}

/**
 * Count specific node types in a subtree
 * @param node
 * @param predicate
 * @returns
 */
export function countNodesOfType(
  node: ASTNode,
  predicate: (node: ASTNode) => boolean
): number {
  let count = 0;
  walkAST(node, (n) => {
    if (predicate(n)) count++;
  });
  return count;
}

/**
 * Find all nodes of a specific type
 * @param node
 * @param predicate
 * @returns
 */
export function findNodesOfType(
  node: ASTNode,
  predicate: (node: ASTNode) => boolean
): ASTNode[] {
  const nodes: ASTNode[] = [];
  walkAST(node, (n) => {
    if (predicate(n)) nodes.push(n);
  });
  return nodes;
}

/**
 * Traverse AST with a visitor function
 * @param node
 * @param visitor
 */
export function traverseAST(
  node: ASTNode,
  visitor: (node: ASTNode) => void
): void {
  walkAST(node, visitor);
}

/**
 * Filter violations by severity
 * @param minSeverity
 * @param violations
 * @returns
 */
export function filterViolationsBySeverity(
  violations: Violation[],
  minSeverity?: SeverityLevel
): Violation[] {
  if (!minSeverity) {
    return violations;
  }

  const minLevel = SEVERITY_RANK[minSeverity] || 0;

  return violations.filter(v =>
    SEVERITY_RANK[v.severity] >= minLevel
  );
}

/**
 * Sort violations by severity, file, and line
 * @param violations
 * @returns
 */
export function sortViolations(violations: Violation[]): Violation[] {
  return violations.sort((a, b) => {
    // Sort by severity first
    const severityDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (severityDiff !== 0) return severityDiff;

    // Then by file
    const fileDiff = a.file.localeCompare(b.file);
    if (fileDiff !== 0) return fileDiff;

    // Then by line
    return (a.line || 0) - (b.line || 0);
  });
}

/**
 * Create a standard analyzer function
 * @param defaultConfig
 * @param fileAnalyzer
 * @param name
 * @returns The analyzer: given files and a config, it runs `fileAnalyzer` on each and
 *   resolves to the combined result, its violations filtered to `minSeverity` and sorted.
 */
export function createAnalyzer(
  name: string,
  fileAnalyzer: FileAnalyzerFunction,
  defaultConfig: any = {}
) {
  return async (files: string[], config: Record<string, unknown>, options?: { minSeverity?: string }) => {
    const mergedConfig = { ...defaultConfig, ...config };
    const result = await processFiles(files, fileAnalyzer, name, { config: mergedConfig });

    // Apply filtering and sorting
    result.violations = sortViolations(
      filterViolationsBySeverity(result.violations, options?.minSeverity as SeverityLevel | undefined)
    );

    return result;
  };
}
