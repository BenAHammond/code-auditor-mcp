/**
 * Go's remedy for a doc comment that does not open with its name: it quotes
 * what the comment opens with and shows the wanted first line.
 */
import { describe, it, expect } from 'vitest';
import { LANGUAGE_IDIOMS } from './idioms.js';
import type { MisformedDoc } from '../facts/documentation.js';

/** Go's remedy; fails the test loudly if Go has none. */
function misformedDoc(m: MisformedDoc): string {
  const remedy = LANGUAGE_IDIOMS.go.misformedDoc;
  if (!remedy) throw new Error('Go has no misformedDoc idiom');
  return remedy(m);
}

describe('Go misformed doc comment remedy', () => {
  it('a name glued to a colon is explained as the missing space, not a missing name', () => {
    const text = misformedDoc({ name: 'GapFallback', opening: 'GapFallback: no account…', allowArticle: false });
    expect(text).toContain('`GapFallback: no account…`');
    expect(text).toContain('runs straight into `:`');
    expect(text).toContain('`// GapFallback is …`');
  });

  it('a comment that opens with other words is quoted and given the wanted first line', () => {
    const text = misformedDoc({ name: 'GapSignOff', opening: 'Retired: a typed…', allowArticle: false });
    expect(text).toContain('It opens with `Retired: a typed…`');
    expect(text).not.toContain('runs straight into');
    expect(text).toContain('`// GapSignOff …`');
  });

  it('names the optional article only where the convention allows one', () => {
    expect(misformedDoc({ name: 'Store', opening: 'Keeps rows.', allowArticle: true })).toContain('A, An or The');
    expect(misformedDoc({ name: 'Load', opening: 'Reads the file.', allowArticle: false })).not.toContain('A, An or The');
  });
});
