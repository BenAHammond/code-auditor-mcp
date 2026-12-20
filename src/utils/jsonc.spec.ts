import { describe, it, expect } from 'vitest';
import { parseJsonc, stripJsonc } from './jsonc.js';

describe('parseJsonc', () => {
  it('drops line and block comments and trailing commas outside strings', () => {
    expect(parseJsonc('{\n  // c\n  "a": [1, 2, /* b */ ],\n  "b": { "c": 3, },\n}')).toEqual({ a: [1, 2], b: { c: 3 } });
  });

  it('leaves comment-like and comma-like text inside strings alone', () => {
    expect(parseJsonc('{ "url": "https://x/*y*/", "s": "a,}", "q": "say \\"//hi\\"" }')).toEqual({ url: 'https://x/*y*/', s: 'a,}', q: 'say "//hi"' });
  });

  it('keeps a comma that separates values', () => {
    expect(stripJsonc('[1, // one\n 2]')).toBe('[1, \n 2]');
  });
});
