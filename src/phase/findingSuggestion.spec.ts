/**
 * Fix text reaches the agent: a rule's suggestion, else its resolution summary,
 * and React's analyzer text survives the phase rule.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { findingSuggestion } from './findingSuggestion.js';
import { analyzeReactComponents } from './runner.js';
import { detectDroppedErrors } from './rules/shortcuts.js';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';
import { extractReactComponents } from '../languages/readers/reactComponents.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

describe('finding suggestions', () => {
  it('a rule suggestion wins; a resolution summary stands in; neither gives none', () => {
    expect(findingSuggestion({ suggestion: 'Do X.', resolution: { action: 'a', summary: 'Do Y.' } })).toBe('Do X.');
    expect(findingSuggestion({ resolution: { action: 'a', summary: 'Do Y.' } })).toBe('Do Y.');
    expect(findingSuggestion({ suggestion: '  ' })).toBeUndefined();
  });

  it('the missing-key finding from the react rule carries fix text naming `key`', async () => {
    const source = 'export function List({ items }: { items: string[] }) {\n  return <ul>{items.map((i) => <li>{i}</li>)}</ul>;\n}\n';
    const adapter = LanguageRegistry.getInstance().getAdapterForFile('src/List.tsx');
    const ast = await adapter.parse('src/List.tsx', source);
    const fact = extractReactComponents({ file: 'src/List.tsx', format: 'tsx', source, ast, adapter });
    const findings = await analyzeReactComponents([fact]);
    const missingKey = findings.find((f) => f.message.includes('list without keys'));
    expect(missingKey?.suggestion).toContain('key');
  });

  it('a dropped file-read error says to keep the empty result for a missing path only and rethrow the rest', () => {
    const [f] = detectDroppedErrors([{ file: 'a.ts', line: 2, column: 3, value: '[]', io: 'readdirSync' }]);
    expect(f.suggestion).toContain('ENOENT');
    expect(f.suggestion).toContain('ENOTDIR');
    expect(f.suggestion).toMatch(/rethrow/i);
  });

  it('every dropped-error finding has a suggestion', () => {
    const [f] = detectDroppedErrors([{ file: 'a.ts', line: 2, column: 3, value: 'null', io: 'await' }]);
    expect(f.suggestion?.length).toBeGreaterThan(0);
  });
});

describe('phase finding → violation', () => {
  it('carries the suggestion, or the resolution summary when there is none', async () => {
    const { phaseFindingToViolation } = await import('../auditRunner.js');
    const base = { ruleId: 'dropped-error', severity: 'high' as const, message: 'm', file: 'a.ts', line: 1 };
    expect(phaseFindingToViolation({ ...base, suggestion: 'Do X.' }, { matchedProfileNames: [] }).suggestion).toBe('Do X.');
    expect(phaseFindingToViolation({ ...base, resolution: { action: 'a', summary: 'Do Y.' } }, { matchedProfileNames: [] }).suggestion).toBe('Do Y.');
    expect(phaseFindingToViolation(base, { matchedProfileNames: [] })).not.toHaveProperty('suggestion');
  });
});
