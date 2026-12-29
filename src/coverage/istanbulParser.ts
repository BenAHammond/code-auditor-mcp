/**
 * Istanbul (JSON) coverage parser — Spec 15 R4.
 *
 * Parses Istanbul/nyc JSON coverage output. The format is a map of
 * file paths → coverage data objects with statementMap, fnMap, and hit counts.
 *
 * Format reference: https://github.com/istanbuljs/istanbuljs
 */

interface ParsedFile {
  sourceFile: string;
  /** Set of covered line numbers (statement hit count > 0) */
  coveredLines: Set<number>;
  /** Map of function name → { line, hitCount } */
  functions: Map<string, { line: number; hitCount: number }>;
  /** Total statements */
  totalStatements: number;
  /** Covered statements */
  coveredStatements: number;
}

/**
 * Parse Istanbul JSON coverage data string.
 *
 * @param content - The coverage file's JSON text (a coverage map, or a report wrapping one).
 * @returns One entry per source file in the coverage map; none when the JSON holds no map.
 */
export function parseIstanbul(content: string): ParsedFile[] {
  const raw: unknown = JSON.parse(content);

  // Istanbul output can be a top-level map of file → data, or wrapped in
  // an object with a `coverage` or individual file keys.
  const data = extractCoverageMap(raw);
  if (!data) return [];

  const results: ParsedFile[] = [];

  for (const [filePath, fileData] of Object.entries(data)) {
    if (!fileData || typeof fileData !== 'object') continue;
    const fd = fileData as Record<string, unknown>;

    // Use `path` field if available, otherwise use the key
    const sourceFile = typeof fd.path === 'string' ? fd.path : filePath;
    const coveredLines = new Set<number>();
    const functions = new Map<string, { line: number; hitCount: number }>();

    // Build line coverage from statements
    const stmtMap = fd.statementMap as Record<string, { start: { line: number } }> | undefined;
    const s = fd.s as Record<string, number> | undefined;

    if (stmtMap && s) {
      for (const [stmtId, loc] of Object.entries(stmtMap)) {
        const hitCount = s[stmtId] ?? 0;
        if (hitCount > 0 && loc?.start?.line) {
          coveredLines.add(loc.start.line);
        }
      }
    }

    // Build function coverage
    const fnMap = fd.fnMap as Record<string, {
      name: string;
      decl?: { start?: { line?: number } };
      loc?: { start?: { line?: number } };
      line?: number;
    }> | undefined;
    const f = fd.f as Record<string, number> | undefined;

    if (fnMap && f) {
      for (const [fnId, fnData] of Object.entries(fnMap)) {
        if (!fnData || typeof fnData !== 'object') continue;
        const hitCount = f[fnId] ?? 0;
        const line =
          fnData.line ??
          fnData.decl?.start?.line ??
          fnData.loc?.start?.line ??
          0;
        if (fnData.name) {
          functions.set(fnData.name, { line, hitCount });
        }
      }
    }

    const totalStatements = stmtMap ? Object.keys(stmtMap).length : 0;
    const coveredStatements = s
      ? Object.values(s).filter((c) => c > 0).length
      : 0;

    results.push({
      sourceFile,
      coveredLines,
      functions,
      totalStatements,
      coveredStatements,
    });
  }

  return results;
}

/**
 * Extract the coverage data map from a raw Istanbul JSON value.
 * Handles different wrapper formats.
 */
function extractCoverageMap(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null;

  const obj = raw as Record<string, unknown>;

  // Direct map of filePath → coverage data (most common)
  // Check if any value has a `statementMap` field
  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object' && 'statementMap' in (val as Record<string, unknown>)) {
      return obj;
    }
  }

  // "istanbul" key (older format)
  if ('istanbul' in obj) {
    return extractCoverageMap(obj.istanbul);
  }

  // "coverage" or "coverageMap" key
  if ('coverage' in obj) {
    return extractCoverageMap(obj.coverage);
  }

  return null;
}

/**
 * Convert Istanbul parsed files to a file → covered lines map.
 *
 * @param files - The parsed per-file coverage.
 * @returns Each file's path to the set of line numbers a test executed.
 */
export function istanbulToLineCoverage(files: ParsedFile[]): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  for (const f of files) {
    map.set(f.sourceFile, f.coveredLines);
  }
  return map;
}
