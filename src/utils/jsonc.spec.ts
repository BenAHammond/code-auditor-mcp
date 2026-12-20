import { describe, it, expect } from 'vitest';
import { parseJsonc, stripJsonc, isJsoncFile, parseJsonText } from './jsonc.js';

describe('parseJsonc', () => {
  it('drops line and block comments and trailing commas outside strings', () => {
    expect(parseJsonc('{\n  // c\n  "a": [1, 2, /* b */ ],\n  "b": { "c": 3, },\n}')).toEqual({ a: [1, 2], b: { c: 3 } });
  });

  it('leaves comment-like and comma-like text inside strings alone', () => {
    expect(parseJsonc('{ "url": "https://x/*y*/", "s": "a,}", "q": "say \\"//hi\\"" }')).toEqual({ url: 'https://x/*y*/', s: 'a,}', q: 'say "//hi"' });
  });

  it('keeps a comma that separates values', () => {
    expect(JSON.parse(stripJsonc('[1, // one\n 2]'))).toEqual([1, 2]);
  });

  it('keeps every offset: same length, newlines where they were', () => {
    const src = '{\n  /* a\n b */ "x": 1, // c\n}';
    const out = stripJsonc(src);
    expect(out).toHaveLength(src.length);
    expect([...out].map((c, i) => (c === '\n') === (src[i] === '\n')).every(Boolean)).toBe(true);
  });
});

describe('isJsoncFile — files whose tool reads JSONC', () => {
  it('accepts tsconfig/jsconfig variants, .vscode settings and the documented configs', () => {
    for (const f of ['tsconfig.json', 'frontend/tsconfig.node.json', 'tsconfig.cypress.json', 'jsconfig.json', '.vscode/settings.json', '.devcontainer/devcontainer.json', 'turbo.json', 'biome.json', '.eslintrc.json']) {
      expect(isJsoncFile(f), f).toBe(true);
    }
  });
  it('leaves strict JSON strict', () => {
    for (const f of ['package.json', 'data/fixture.json', 'composer.json', 'tsconfig-paths.json.bak']) expect(isJsoncFile(f), f).toBe(false);
  });
});

describe('parseJsonText', () => {
  it('reports the original line and column, also after a stripped comment', () => {
    const r = parseJsonText('{\n  /* long\n  comment */ "a": 1\n  "b": 2\n}', true);
    expect('error' in r && r.error).toMatchObject({ line: 4, column: 3 });
  });
  it('says an empty file is empty', () => {
    expect(parseJsonText('  \n', false)).toEqual({ error: { reason: 'the file is empty', line: 1, column: 1 } });
  });
  it('parses a valid non-object document', () => {
    expect(parseJsonText('[1, 2]', false)).toEqual({ value: [1, 2] });
  });
});
