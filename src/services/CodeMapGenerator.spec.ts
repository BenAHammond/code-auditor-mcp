/**
 * The code map's documentation coverage is the documented share of the
 * indexed functions and components, in any language: read from the index,
 * not from a re-parse of one language's files.
 */
import { describe, it, expect, vi } from 'vitest';
import type { EnhancedFunctionMetadata } from '../types.js';

const INDEXED: Partial<EnhancedFunctionMetadata>[] = [
  { name: 'load', filePath: '/p/store.go', lineNumber: 3, language: 'go', jsDoc: { description: 'load reads one row.' } as EnhancedFunctionMetadata['jsDoc'] },
  { name: 'save', filePath: '/p/store.go', lineNumber: 9, language: 'go' },
  { name: 'render', filePath: '/p/view.ts', lineNumber: 1, language: 'typescript', metadata: { jsDoc: 'Renders the view.' } as EnhancedFunctionMetadata['metadata'] },
];

vi.mock('../codeIndexService.js', () => ({
  getAllFunctions: async () => INDEXED,
  getDatabase: async () => ({}),
}));

const { CodeMapGenerator } = await import('./CodeMapGenerator.js');

describe('code map documentation coverage', () => {
  it('is the documented share of indexed functions, across languages', async () => {
    const map = await new CodeMapGenerator().generateCodeMap('/p');
    expect(map.stats.documentationCoverage).toBe(67);
  });

  it('is shown in the text overview when documentation is included', async () => {
    const generator = new CodeMapGenerator();
    const map = await generator.generateCodeMap('/p');
    expect(generator.formatAsText(map, { includeDocumentation: true })).toContain('Documentation Coverage: 67%');
  });
});
