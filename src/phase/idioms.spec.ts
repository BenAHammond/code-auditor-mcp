/** Remedy wording comes from the file's language, and a missing idiom is loud. */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { idiomFor } from './idioms.js';

beforeAll(() => initializeLanguages());

describe('idiomFor', () => {
  it('uses each language\'s own form', () => {
    expect(idiomFor('/p/a.ts', 'envRead')('API_KEY')).toBe('process.env.API_KEY');
    expect(idiomFor('/p/a.go', 'envRead')('API_KEY')).toBe('os.Getenv("API_KEY")');
    expect(idiomFor('/p/a.go', 'deprecationAuthority')).toBe('SA1019');
    expect(idiomFor('/p/a.mjs', 'deprecationAuthority')).toBe('no-deprecated');
  });

  it('gives a file no language reads the environment-read wording', () => {
    expect(idiomFor('/p/.env.test', 'envRead')('TOKEN')).toBe('process.env.TOKEN');
  });

  it('fails loudly when the language has no wording for the idiom', () => {
    expect(() => idiomFor('/p/a.lua', 'commandInjection')).toThrow(/No 'commandInjection' idiom for lua/);
    expect(() => idiomFor('/p/a.ts', 'sqlSpliceRemedy')).toThrow(/No 'sqlSpliceRemedy' idiom/);
  });
});
