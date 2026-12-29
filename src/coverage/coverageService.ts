/**
 * Coverage import service — Spec 15 R4.
 *
 * Orchestrates importing coverage data from lcov .info or Istanbul JSON files,
 * auto-detecting the format and storing results in the CodeIndexDB.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { CodeIndexDB } from '../codeIndexDB.js';
import { parseLcov, lcovToLineCoverage } from './lcovParser.js';
import { parseIstanbul, istanbulToLineCoverage } from './istanbulParser.js';
import { isGoCoverProfile, parseGoCover, goCoverToLineCoverage, goModulePath } from './goCoverParser.js';

/**
 * The coverage report formats code-auditor can import: LCOV, Istanbul JSON and Go cover
 * profiles.
 */
export type CoverageFormat = 'lcov' | 'istanbul' | 'go';

/**
 * Summary of one coverage import: the detected format, how many files and entries were
 * stored, and the source report.
 */
export interface ImportResult {
  format: CoverageFormat;
  filesImported: number;
  entriesImported: number;
  basis: 'measured';
  source: string;
}

/**
 * Detect the coverage format from file content.
 * LCOV files start with "TN:", Go cover profiles with "mode:", and Istanbul
 * files are JSON.
 * @param content - The coverage file's text.
 * @returns The format to parse it with.
 */
export function detectFormat(content: string): CoverageFormat {
  const trimmed = content.trim();
  if (isGoCoverProfile(trimmed)) return 'go';
  if (trimmed.startsWith('TN:') || trimmed.startsWith('SF:')) {
    return 'lcov';
  }
  return 'istanbul';
}

/** One coverage report read into line coverage per file. */
type CoverageReading = { lineCoverage: Map<string, Set<number>>; filesImported: number };

/** How each detected report format is read. */
const COVERAGE_READERS: Readonly<Record<CoverageFormat, (raw: string, projectRoot: string) => Promise<CoverageReading>>> = {
  go: async (raw, projectRoot) => {
    const lineCoverage = goCoverToLineCoverage(parseGoCover(raw), await readGoModulePath(projectRoot));
    return { lineCoverage, filesImported: lineCoverage.size };
  },
  lcov: async (raw) => {
    const entries = parseLcov(raw);
    return {
      lineCoverage: lcovToLineCoverage(entries),
      filesImported: new Set(entries.map((e) => e.sourceFile).filter(Boolean)).size,
    };
  },
  istanbul: async (raw) => {
    const parsed = parseIstanbul(raw);
    return { lineCoverage: istanbulToLineCoverage(parsed), filesImported: parsed.length };
  },
};

/**
 * Import a coverage file into the CodeIndexDB.
 *
 * @param filePath - Path to the coverage file (.info or .json)
 * @param projectRoot - Project root for resolving relative paths
 * @returns Import statistics
 */
export async function importCoverageFile(
  filePath: string,
  projectRoot: string,
): Promise<ImportResult> {
  const raw = await fs.readFile(filePath, 'utf-8');
  const format = detectFormat(raw);

  const { lineCoverage, filesImported } = await COVERAGE_READERS[format](raw, projectRoot);

  // Query the project's own indexed functions and match against coverage —
  // the index of `projectRoot`, not of the directory the command ran from.
  const db = CodeIndexDB.getInstance(undefined, projectRoot);
  await db.initialize();

  const allFunctions = (db as any).rawDb
    .prepare(
      `SELECT id, name, file_path, line_number, is_exported FROM functions
       WHERE language IN ('typescript', 'javascript', 'go')`,
    )
    .all() as Array<{
    id: number;
    name: string;
    file_path: string;
    line_number: number;
    is_exported: number;
  }>;

  const entries = matchFunctionsToCoverage(allFunctions, lineCoverage, projectRoot, filePath);

  const entriesImported = entries.filter((e) => e.covered).length;

  db.coverage.importCoverageData(entries);

  return {
    format,
    filesImported,
    entriesImported,
    basis: 'measured',
    source: filePath,
  };
}

/** One indexed function as the coverage match reads it. */
export interface IndexedFunctionRow {
  name: string;
  file_path: string;
  line_number: number;
}

/** One measured coverage row ready for `coverage_data`. */
export interface MeasuredCoverageEntry {
  functionName: string;
  filePath: string;
  lineNumber: number;
  basis: 'measured';
  covered: boolean;
  source: string;
}

/**
 * Judge each indexed function covered when the line it starts on was executed.
 * A coverage path matches a function's file by absolute path (resolved against
 * the project root) or verbatim.
 * @param functions - The indexed functions to judge.
 * @param lineCoverage - Coverage path → executed line numbers.
 * @param projectRoot - The root coverage paths are resolved against.
 * @param source - The coverage file's path, stored on each row.
 * @returns One measured row per function.
 */
export function matchFunctionsToCoverage(
  functions: readonly IndexedFunctionRow[],
  lineCoverage: Map<string, Set<number>>,
  projectRoot: string,
  source: string,
): MeasuredCoverageEntry[] {
  const absoluteProjectRoot = path.resolve(projectRoot);
  return functions.map((fn) => {
    const fnAbsPath = normalizePath(path.resolve(absoluteProjectRoot, fn.file_path));
    let covered = false;
    for (const [covFilePath, coveredLines] of lineCoverage) {
      const absPath = normalizePath(path.resolve(absoluteProjectRoot, covFilePath));
      if (absPath === fnAbsPath || covFilePath === fn.file_path) {
        covered = coveredLines.has(fn.line_number);
        break;
      }
    }
    return { functionName: fn.name, filePath: fn.file_path, lineNumber: fn.line_number, basis: 'measured', covered, source };
  });
}

/**
 * Generate a coverage report from the project's index.
 * @param projectRoot - The project whose index to report on (default: the current directory's project).
 * @returns Function totals, the covered rate, coverage by risk decile, the
 *   untested top-decile functions, and whether the import is stale.
 */
export async function generateCoverageReport(projectRoot?: string): Promise<{
  totalFunctions: number;
  coveredFunctions: number;
  coverageRate: number;
  byRiskDecile: Array<{ decile: number; covered: number; total: number; rate: number }>;
  untestedTopDecile: Array<{
    functionName: string;
    filePath: string;
    riskScore: number;
    basis: string;
  }>;
  staleImport: boolean;
}> {
  const db = CodeIndexDB.getInstance(undefined, projectRoot);
  await db.initialize();

  const byRiskDecile = db.coverage.getCoverageByRiskDecile(10);
  const untestedTopDecile = db.coverage.getUntestedTopDecile(0.1);
  const staleImport = db.coverage.isCoverageStale();

  // Overall stats
  const totalResult = (db as any).rawDb
    .prepare('SELECT COUNT(*) as cnt FROM functions')
    .get() as { cnt: number };
  const coveredResult = (db as any).rawDb
    .prepare(
      `SELECT COUNT(DISTINCT function_name || ':' || file_path) as cnt
       FROM coverage_data WHERE covered = 1`,
    )
    .get() as { cnt: number };

  const totalFunctions = totalResult.cnt;
  const coveredFunctions = coveredResult.cnt;
  const coverageRate = totalFunctions > 0 ? coveredFunctions / totalFunctions : 0;

  return {
    totalFunctions,
    coveredFunctions,
    coverageRate,
    byRiskDecile,
    untestedTopDecile,
    staleImport,
  };
}

// ── Helpers ──────────────────────────────────────────────────────────────

/** The module path from the project root's go.mod, or null when there is none. */
async function readGoModulePath(projectRoot: string): Promise<string | null> {
  try {
    return goModulePath(await fs.readFile(path.join(projectRoot, 'go.mod'), 'utf-8'));
  } catch {
    return null;
  }
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}
