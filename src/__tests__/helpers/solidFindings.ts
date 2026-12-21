/**
 * The SOLID rules over one in-memory source file, as the audit runs them
 * (parse, file-symbols and resolution facts, src/phase/rules/solid.ts), with
 * each finding in the `Violation` shape the specs read (`rule`, not `ruleId`).
 */

import { runFileSymbolsSlice } from '../../phase/runner.js';
import { DEFAULT_SOLID_CONFIG } from '../../config/solidConfig.js';
import type { Finding, ThresholdValues } from '../../phase/types.js';

/** A SOLID finding, keyed the way the specs read it. */
export type SolidViolation = {
  rule: string;
  severity: string;
  message: string;
  file: string;
  line?: number;
  column?: number;
  symbol?: string;
  resolution?: Finding['resolution'];
};

/**
 * The SOLID rules' findings on one file.
 *
 * @param code - The file's source.
 * @param file - Its path (the extension picks the language).
 * @param thresholds - Rule thresholds; the SOLID defaults when omitted.
 * @returns The findings, in rule order.
 */
export async function solidViolations(
  code: string,
  file = 'test.ts',
  thresholds: ThresholdValues = DEFAULT_SOLID_CONFIG as ThresholdValues,
): Promise<SolidViolation[]> {
  const findings = await runFileSymbolsSlice([{ path: file, content: code }], thresholds);
  return findings.map((f) => ({
    rule: f.ruleId,
    severity: f.severity,
    message: f.message,
    file: f.file,
    line: f.line,
    column: f.column,
    symbol: f.symbol,
    resolution: f.resolution,
  }));
}
