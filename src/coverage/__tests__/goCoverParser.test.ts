import { describe, it, expect } from 'vitest';
import {
  parseGoCover,
  goCoverToLineCoverage,
  goModulePath,
  GoCoverParseError,
} from '../goCoverParser.js';
import { detectFormat, matchFunctionsToCoverage } from '../coverageService.js';
import { uncoveredRiskRule } from '../../phase/rules/crossDomain.js';
import type { CoverageFact, Finding } from '../../phase/types.js';
import type { FunctionIndexFact } from '../../facts/functionIndex.js';

const PROFILE = `mode: count
example.com/app/pkg/orders.go:10.40,14.2 3 5
example.com/app/pkg/orders.go:20.30,24.2 2 0
mode: count
example.com/app/cmd/main.go:5.13,7.2 1 1
`;

describe('goCoverParser', () => {
  it('is detected from its mode header', () => {
    expect(detectFormat(PROFILE)).toBe('go');
    expect(detectFormat('TN:\nSF:a.ts\n')).toBe('lcov');
  });

  it('parses each block, skipping the header a concatenated profile repeats', () => {
    expect(parseGoCover(PROFILE)).toEqual([
      { file: 'example.com/app/pkg/orders.go', startLine: 10, endLine: 14, count: 5 },
      { file: 'example.com/app/pkg/orders.go', startLine: 20, endLine: 24, count: 0 },
      { file: 'example.com/app/cmd/main.go', startLine: 5, endLine: 7, count: 1 },
    ]);
  });

  it("maps module-qualified paths to repository paths with go.mod's module path", () => {
    const module = goModulePath('// comment\nmodule example.com/app\n\ngo 1.22\n');
    expect(module).toBe('example.com/app');
    const lines = goCoverToLineCoverage(parseGoCover(PROFILE), module);
    expect([...lines.keys()].sort()).toEqual(['cmd/main.go', 'pkg/orders.go']);
    expect(lines.get('pkg/orders.go')!.has(12)).toBe(true);
    expect(lines.get('pkg/orders.go')!.has(20)).toBe(false);
  });

  it('reports the line number of a malformed line and returns nothing', () => {
    const bad = 'mode: set\nexample.com/app/a.go:1.1,2.2 1 1\nexample.com/app/a.go:3.1 1\n';
    expect(() => parseGoCover(bad)).toThrow(GoCoverParseError);
    expect(() => parseGoCover(bad)).toThrow(/line 3/);
    expect(() => parseGoCover('example.com/app/a.go:1.1,2.2 1 1\n')).toThrow(/line 1/);
  });

  it('imports a function whose opening block ran zero times as uncovered', () => {
    const lines = goCoverToLineCoverage(parseGoCover(PROFILE), 'example.com/app');
    const entries = matchFunctionsToCoverage(
      [
        { name: 'PlaceOrder', file_path: 'pkg/orders.go', line_number: 10 },
        { name: 'CancelOrder', file_path: 'pkg/orders.go', line_number: 20 },
      ],
      lines,
      '/repo',
      'cover.out',
    );
    expect(entries.map((e) => [e.functionName, e.covered])).toEqual([
      ['PlaceOrder', true],
      ['CancelOrder', false],
    ]);
    expect(entries.every((e) => e.basis === 'measured')).toBe(true);
  });

  it('uncovered-risk reports a top-decile Go function whose block never ran', () => {
    const fn = (name: string, line: number): FunctionIndexFact => ({
      file: 'pkg/orders.go', name, line, endLine: line + 4, entityType: 'function', componentType: null,
      isExported: true, complexity: 1, body: null, functionCalls: [], usedImports: [],
      deferredReleases: [], callDischarges: [], language: 'go',
    });
    const rows = matchFunctionsToCoverage(
      [{ name: 'PlaceOrder', file_path: 'pkg/orders.go', line_number: 10 }, { name: 'CancelOrder', file_path: 'pkg/orders.go', line_number: 20 }],
      goCoverToLineCoverage(parseGoCover(PROFILE), 'example.com/app'),
      '/repo',
      'cover.out',
    );
    const coverage: CoverageFact = {
      measuredCount: rows.length, source: 'cover.out', importedAt: '2026-12-17T00:00:00Z', lastFullSync: null,
      entries: rows.map((r) => ({ functionName: r.functionName, filePath: r.filePath, covered: r.covered })),
    };
    const findings = uncoveredRiskRule.analyze({
      projectRoot: '/repo',
      facts: {
        'function-index': [fn('PlaceOrder', 10), fn('CancelOrder', 20)],
        'test-functions': { testGlobs: [], files: [], functions: [] },
        hotspot: [
          { target: 'pkg/orders.go:PlaceOrder', type: 'function', score: 300 },
          { target: 'pkg/orders.go:CancelOrder', type: 'function', score: 200 },
        ],
        coverage,
      },
      formats: ['go'],
      thresholds: { coverage: { topRiskDecile: 1 } },
    }) as Finding[];
    expect(findings.map((f) => `${f.file}:${f.line}`)).toEqual(['pkg/orders.go:20']);
  });
});
