/**
 * The shared glob rule: dot segments match like any other path segment.
 */

import { describe, it, expect } from 'vitest';
import { matchesAnyGlob, matchesGlob } from './globMatch.js';

describe('matchesGlob', () => {
  it('matches a project checked out under a hidden directory', () => {
    expect(matchesGlob('/home/u/.local/src/app/src/__tests__/a.ts', '**/__tests__/**')).toBe(true);
    expect(matchesGlob('/home/u/.local/src/app/db/migrations/001.sql', '**/migrations/**')).toBe(true);
  });

  it('matches files inside a dot folder of the project', () => {
    expect(matchesGlob('.storybook/main.ts', '**/*.ts')).toBe(true);
  });

  it('does not match what the glob excludes', () => {
    expect(matchesGlob('/home/u/.local/src/app/src/a.ts', '**/__tests__/**')).toBe(false);
  });

  it('an empty list matches nothing', () => {
    expect(matchesAnyGlob('/a/b.ts', [])).toBe(false);
  });
});
