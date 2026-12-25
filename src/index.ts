/**
 * Code Auditor
 * Main entry point for the code quality audit library
 * 
 * Exports all public APIs for programmatic use
 */

// Main audit runner
export { createAuditRunner, runAudit, AuditProgress } from './auditRunner.js';

// Import for default export
import { VERSION } from './version.generated.js';
import { createAuditRunner as _createAuditRunner, runAudit as _runAudit } from './auditRunner.js';

// Configuration
export { 
  AuditConfig, 
  loadConfig,
  validateConfig
} from './config/configLoader.js';

export {
  getDefaultConfig,
  getProjectTypeDefaults,
  getEnvironmentDefaults,
  DEFAULT_ANALYZER_CONFIGS
} from './config/defaults.js';

// Types
export {
  // Core types
  AuditOptions,
  AuditRunnerOptions,
  AuditResult,
  AuditSummary,
  AuditMetadata,
  ReportFormat,
  SeverityLevel,
  
  // Violation types
  Violation,
  SOLIDViolation,
  DRYViolation,
  AuthPatternIssue,
  
  // Analysis types
  PageAnalysis,
  RouteAnalysis,
  DataAccessPattern,
  QueryInfo,
  
  // Analyzer types
  AnalyzerResult,
  BaseAnalyzerOptions,
  
  // Recommendation types
  Recommendation,
  RecommendationPriority,
  
  // File info types
  FileInfo,
  ExportInfo
} from './types.js';

// Analyzers (legacy functional analyzers removed in spec-17;
// use Universal class-based analyzers via auditRunner instead)
// export { securityAnalyzer } from './analyzers/securityAnalyzer.js';
// export { componentAnalyzer } from './analyzers/componentAnalyzer.js';

// Analyzer utilities
export * from './analyzers/analyzerUtils.js';

// Report Generators
export { 
  generateReport,
  createReportGenerator,
  ReportGenerator 
} from './reporting/reportGenerator.js';
export { 
  generateHTMLReport,
  HTMLReportGenerator, 
  HTMLReportConfig 
} from './reporting/htmlReportGenerator.js';
export { 
  generateJSONReport,
  generateCompactJSONReport,
  JSONReportGenerator, 
  JSONReportConfig 
} from './reporting/jsonReportGenerator.js';
export {
  generateCSVReport,
  generateSummaryCSVReport,
  generatePivotCSVReport,
  CSVReportGenerator,
  CSVReportConfig
} from './reporting/csvReportGenerator.js';
export {
  generateSARIFReport,
  SARIFReportGenerator,
  SARIFReportConfig
} from './reporting/sarifReportGenerator.js';

// Utilities
export {
  parseTypeScriptFile,
  isNodeExported,
  getNodeName,
  getLineAndColumn,
  getNodeText,
  findNodesByKind,
  getImports,
  getExports,
  findFunctions,
  findClasses,
  calculateComplexity,
  getASTNode
} from './languages/index.js';

export {
  discoverFiles,
  FileDiscoveryOptions,
  DEFAULT_EXCLUDED_DIRS,
  TYPESCRIPT_EXTENSIONS,
  JAVASCRIPT_EXTENSIONS,
  ALL_EXTENSIONS
} from './utils/fileDiscovery.js';

/** The package version this build was stamped with (package.json at build time). */
export const version = VERSION;

/**
 * Create a pre-configured audit runner for specific project types
 *
 * @param projectType - Project type whose defaults seed the runner config.
 * @param options - Runner options overriding the project-type defaults.
 * @returns A configured audit runner.
 */
export async function createProjectAuditRunner(
  projectType: 'nextjs' | 'react' | 'vue' | 'angular' | 'node' | 'generic',
  options?: any
): Promise<any> {
  const { createAuditRunner } = await import('./auditRunner.js');
  const { getProjectTypeDefaults } = await import('./config/defaults.js');
  const projectDefaults = getProjectTypeDefaults(projectType);
  const mergedOptions = {
    ...projectDefaults,
    ...options
  };
  
  return createAuditRunner(mergedOptions);
}

/**
 * List available report formats
 */
export function getAvailableFormats(): string[] {
  return ['html', 'json', 'csv', 'sarif'];
}

// Default export for convenience
export default {
  runAudit: _runAudit,
  createAuditRunner: _createAuditRunner,
  createProjectAuditRunner,
  getAvailableFormats,
  version
};

