import { describe, it, expect } from 'vitest';
import { zeroFilesFailure, BROKEN_TOOL_EXIT } from './zeroFilesGate.js';
import { runZeroFilesDiagnostics } from './auditRunner.js';

describe('zero-files gate', () => {
  it('a dark analyzer is a broken tool: non-zero and not the gating code 2', () => {
    const failure = zeroFilesFailure([{ kind: 'zero-files', analyzerName: 'function-index' }]);
    expect(failure).not.toBeNull();
    expect(failure!.exitCode).toBe(BROKEN_TOOL_EXIT);
    expect(failure!.exitCode).not.toBe(0);
    expect(failure!.exitCode).not.toBe(2);
    expect(failure!.message).toContain('function-index');
  });

  it('passes when no analyzer is dark', () => {
    expect(zeroFilesFailure([{ kind: 'no-result', analyzerName: 'x' }])).toBeNull();
    expect(zeroFilesFailure([])).toBeNull();
  });

  it('a run with no parsed file reports no dark analyzer', () => {
    const results = { 'function-index': { status: { status: 'visitor-ran', filesProcessed: 0 } } } as any;
    expect(runZeroFilesDiagnostics(['function-index'], results, 0)).toEqual([]);
    // Control: the same result with a parsed file to match is a dark analyzer.
    expect(runZeroFilesDiagnostics(['function-index'], results, 1).map((w) => w.kind)).toEqual(['zero-files']);
  });
});
