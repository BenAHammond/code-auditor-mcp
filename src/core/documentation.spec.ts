/** The documentation judgments over plain facts, with no language in sight. */
import { describe, it, expect } from 'vitest';
import { undocumentedFunctions, undocumentedTypes, undocumentedValues, undocumentedMethods, type DocumentationConfig } from './documentation.js';
import type { DeclarationDocFact } from '../facts/documentation.js';
import type { FileFunctionSymbol } from '../facts/symbols.js';

const cfg: DocumentationConfig = { requireFunctionDocs: true, requireClassDocs: true, scope: 'public', docsMinLines: 5, exemptPatterns: [] };

const decl = (d: Partial<DeclarationDocFact> & Pick<DeclarationDocFact, 'kind' | 'noun' | 'name'>): DeclarationDocFact => ({
  file: '/p/a.x', line: 3, column: 1, exported: true, doc: null, declLine: 3, groupDoc: false, ...d,
});

describe('opening convention (opensWithName)', () => {
  it('judges a comment only where the language declares a convention', () => {
    const noConvention = decl({ kind: 'function', noun: 'function', name: 'Load', doc: 'Reads the file.' });
    expect(undocumentedFunctions([], [noConvention], cfg)).toEqual([]);
    const misformed = { ...noConvention, opensWithName: 'name' as const };
    const [issue] = undocumentedFunctions([], [misformed], cfg);
    expect(issue.message).toBe("doc comment for exported function 'Load' does not start with 'Load '");
    expect(issue.misformed).toEqual({ name: 'Load', opening: 'Reads the file.', allowArticle: false });
  });

  it('notices when a later line of the comment opens with the name (two comments run together)', () => {
    const merged = decl({ kind: 'type', noun: 'type', name: 'Evidence', doc: 'Optional fields are filled by enrichment.\nEvidence is one piece of source evidence.', opensWithName: 'name-after-article' });
    const [issue] = undocumentedTypes([], [merged], cfg);
    expect(issue.misformed?.nameOnLaterLine).toBe(true);
    const plain = decl({ kind: 'type', noun: 'type', name: 'Evidence', doc: 'Holds source evidence.', opensWithName: 'name-after-article' });
    expect(undocumentedTypes([], [plain], cfg)[0].misformed?.nameOnLaterLine).toBeUndefined();
  });

  it('records the opening as written, so a name glued to a colon can be shown', () => {
    const glued = decl({ kind: 'value', noun: 'const', name: 'GapFallback', doc: 'GapFallback: no account number matched, so the run used the name.', opensWithName: 'name' });
    const [issue] = undocumentedValues([], [glued], cfg);
    expect(issue.misformed?.opening).toBe('GapFallback: no account…');
  });

  it('allows a leading article where the convention does, and says so', () => {
    const ok = decl({ kind: 'type', noun: 'type', name: 'Store', doc: 'A Store keeps rows.', opensWithName: 'name-after-article' });
    expect(undocumentedTypes([], [ok], cfg)).toEqual([]);
    const bad = { ...ok, doc: 'Keeps rows.' };
    const [issue] = undocumentedTypes([], [bad], cfg);
    expect(issue.message).toBe("doc comment for exported type 'Store' does not start with 'Store '");
    expect(issue.misformed?.allowArticle).toBe(true);
  });
});

describe('nouns come from the fact', () => {
  it('names an undocumented type and value by the reader\'s noun', () => {
    expect(undocumentedTypes([], [decl({ kind: 'type', noun: 'type', name: 'Store' })], cfg)[0].message)
      .toBe("Type 'Store' lacks a documentation comment");
    expect(undocumentedValues([], [decl({ kind: 'value', noun: 'const', name: 'Max' })], cfg)[0].message)
      .toBe("exported const 'Max' lacks a documentation comment");
  });

  it('reports one spec for an undocumented block', () => {
    const block = [decl({ kind: 'value', noun: 'var', name: 'A', line: 4 }), decl({ kind: 'value', noun: 'var', name: 'B', line: 5 })];
    expect(undocumentedValues([], block, cfg).map((i) => i.message)).toEqual([
      "exported var 'A' lacks a documentation comment (or a comment on its block)",
    ]);
  });
});

describe('a method declared apart from its type', () => {
  const method = (exported: boolean): FileFunctionSymbol => ({
    kind: 'function', file: '/p/b.x', name: 'Get', className: '*store', owner: { name: 'store', exported },
    line: 9, endLine: 12, isExported: true, parameterCount: 0, parameterNames: [], lineCount: 4, complexity: 1,
    concernGroups: [], jsDoc: null, isAnonymousOrCallback: false,
  });

  it('is public only when its owner is, as the reader says', () => {
    expect(undocumentedMethods([method(false)], [], cfg)).toEqual([]);
    expect(undocumentedMethods([method(true)], [], cfg).map((i) => i.symbol)).toEqual(['store.Get']);
  });

  it('is judged as a method, never as a free function', () => {
    expect(undocumentedFunctions([method(true)], [], cfg)).toEqual([]);
  });
});
