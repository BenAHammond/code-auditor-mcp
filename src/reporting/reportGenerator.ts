/**
 * Report Generator (Functional)
 * Orchestrates report generation in various formats
 */

import { AuditResult, ReportFormat } from '../types.js';
import { generateHTMLReport } from './htmlReportGenerator.js';
import { generateJSONReport } from './jsonReportGenerator.js';
import { generateCSVReport } from './csvReportGenerator.js';
import { generateSARIFReport, type SARIFReportConfig } from './sarifReportGenerator.js';

/**
 * Generate a report in the specified format.
 *
 * @param result - The audit result to report.
 * @param format - The output format (html, json, csv, or sarif).
 * @param config - Optional SARIF-specific report configuration.
 * @returns The rendered report string.
 */
export function generateReport(result: AuditResult, format: ReportFormat, config?: SARIFReportConfig): string {
  switch (format) {
    case 'html':
      return generateHTMLReport(result);
    case 'json':
      return generateJSONReport(result);
    case 'csv':
      return generateCSVReport(result);
    case 'sarif':
      return generateSARIFReport(result, config);
    default:
      throw new Error(`Unknown report format: ${format}`);
  }
}

/**
 * Create a report generator with custom formatters.
 *
 * @param customFormatters - Optional additional format name to formatter mappings.
 * @returns The generator: `generate` a report in a format, `registerFormatter`, and
 *   `getAvailableFormats`.
 */
export function createReportGenerator(customFormatters?: Record<string, (result: AuditResult) => string>) {
  const formatters: Record<string, (result: AuditResult) => string> = {
    html: generateHTMLReport,
    json: generateJSONReport,
    csv: generateCSVReport,
    sarif: generateSARIFReport,
    ...customFormatters
  };
  
  return {
    generate(result: AuditResult, format: string): string {
      const formatter = formatters[format];
      if (!formatter) {
        throw new Error(`Unknown report format: ${format}`);
      }
      return formatter(result);
    },
    
    registerFormatter(format: string, formatter: (result: AuditResult) => string) {
      formatters[format] = formatter;
    },
    
    getAvailableFormats(): string[] {
      return Object.keys(formatters);
    }
  };
}

/** The report generators' shared functions as one object, for callers of the former class API. */
export const ReportGenerator = {
  generate: generateReport
};