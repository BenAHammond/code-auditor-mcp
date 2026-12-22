/** `undocumentedUnits` over plain header facts: files and packages alike. */
import { describe, it, expect } from 'vitest';
import { undocumentedUnits } from './fileDocumentation.js';
import type { FileHeaderFact } from '../facts/documentation.js';

const fileUnit = (file: string, documentsUnit: boolean): FileHeaderFact => ({
  file, headerDoc: null, unitKind: 'file', unit: file, unitName: file, documentsUnit, inUnit: true, expectedByDefault: false,
});
const pkgFile = (file: string, documentsUnit: boolean, inUnit = true): FileHeaderFact => ({
  file, headerDoc: null, unitKind: 'package', unit: '/p/store', unitName: 'store', documentsUnit, inUnit,
  expectedByDefault: true, remedy: '// Package store …',
});

describe('undocumentedUnits', () => {
  it('follows each unit\'s default when the project sets nothing', () => {
    const out = undocumentedUnits([fileUnit('/p/a.ts', false), pkgFile('/p/store/b.x', false)], undefined);
    expect(out).toEqual([{
      file: '/p/store/b.x', message: "Package 'store' has no package comment (// Package store …) in any of its files", symbol: '/p/store',
      suggestion: expect.stringMatching(/^Add \/\/ Package store …, in one of its files: .*code-audit dismiss/),
    }]);
  });

  it('an explicit choice decides for every unit', () => {
    expect(undocumentedUnits([fileUnit('/p/a.ts', false), pkgFile('/p/store/b.x', false)], false)).toEqual([]);
    expect(undocumentedUnits([fileUnit('/p/a.ts', false)], true)).toEqual([
      { file: '/p/a.ts', message: 'File lacks a leading documentation comment', symbol: '/p/a.ts', suggestion: expect.stringMatching(/^Add .*\/\*\* <what this module provides.*code-audit dismiss/) },
    ]);
  });

  it('one documenting file documents the package; files outside the unit neither count nor anchor', () => {
    expect(undocumentedUnits([pkgFile('/p/store/a.x', false), pkgFile('/p/store/b.x', true)], undefined)).toEqual([]);
    expect(undocumentedUnits([pkgFile('/p/store/a_test.x', true, false), pkgFile('/p/store/b.x', false)], undefined)
      .map((u) => u.file)).toEqual(['/p/store/b.x']);
    expect(undocumentedUnits([pkgFile('/p/store/a_test.x', false, false)], undefined)).toEqual([]);
  });

  it('anchors at the unit\'s first file by path', () => {
    expect(undocumentedUnits([pkgFile('/p/store/z.x', false), pkgFile('/p/store/m.x', false)], undefined)[0].file).toBe('/p/store/m.x');
  });
});
