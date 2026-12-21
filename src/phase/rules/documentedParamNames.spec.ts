import { describe, it, expect } from 'vitest';
import { documentedParamNames } from '../../core/documentation.js';

const names = (doc: string) => [...documentedParamNames(doc)].sort();

describe('documentedParamNames', () => {
  it('reads a tag with no type, a plain type, and a dash description', () => {
    expect(names('/**\n * @param a first\n * @param {string} b - second\n */')).toEqual(['a', 'b']);
  });

  it('reads a type with nested braces', () => {
    const doc = '/**\n * @param {{ version: string } | { error: string }} registry The entry.\n * @param {{name: string, status: number | null}[]} results\n */';
    expect(names(doc)).toEqual(['registry', 'results']);
  });

  it('reads the optional forms [name] and [name=default]', () => {
    expect(names('/** @param {number} [limit] cap\n * @param [mode=fast] how */')).toEqual(['limit', 'mode']);
  });

  it('does not take a word inside a description for a name', () => {
    expect(names('/** Sums values; @returns the total, not a @parameter list. */')).toEqual([]);
  });
});
