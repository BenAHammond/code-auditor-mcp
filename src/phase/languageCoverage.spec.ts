/** A fact reaches a rule only from the languages whose arm reads it. */
import { describe, it, expect } from 'vitest';
import { declareNeeds, formatsReading } from './languageCoverage.js';
import { scopeToFormats } from './phaseModel.js';

const TYPE_NEEDS = declareNeeds({
  typescript: { reads: ['file-symbols'] },
  go: { reads: ['declaration-docs'] },
  lua: { unsupported: true },
});

describe('formatsReading', () => {
  it('lists only the formats of arms that read the fact', () => {
    expect(formatsReading(TYPE_NEEDS.languages, 'file-symbols').sort()).toEqual(['javascript', 'tsx', 'typescript']);
    expect(formatsReading(TYPE_NEEDS.languages, 'declaration-docs')).toEqual(['go']);
  });

  it('drops a shared fact\'s items from a language that judges by another fact', () => {
    const symbols = [{ name: 'TsClass' }, { name: 'GoStruct' }];
    const scoped = scopeToFormats(symbols, ['typescript', 'go'], formatsReading(TYPE_NEEDS.languages, 'file-symbols'));
    expect(scoped).toEqual([{ name: 'TsClass' }]);
  });
});
