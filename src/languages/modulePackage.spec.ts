/** Each language's package (cluster) convention for a file path. */
import { describe, it, expect } from 'vitest';
import { typeScriptPackageOf } from './typescript/modulePackage.js';
import { goPackageOf } from './go/modulePackage.js';

describe('typeScriptPackageOf', () => {
  it('takes the directory under src/, else the file\'s own directory, else root', () => {
    expect(typeScriptPackageOf('/r/src/billing/invoice.ts')).toBe('billing');
    expect(typeScriptPackageOf('/r/src')).toBe('src');
    expect(typeScriptPackageOf('/r/lib/util.ts')).toBe('lib');
    expect(typeScriptPackageOf('util.ts')).toBe('root');
  });
});

describe('goPackageOf', () => {
  it('is the file\'s directory, or main at the root', () => {
    expect(goPackageOf('/r/internal/store/rows.go')).toBe('store');
    expect(goPackageOf('main.go')).toBe('main');
  });
});
