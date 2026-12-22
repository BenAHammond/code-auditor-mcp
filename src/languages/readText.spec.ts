/**
 * readText: null when there is no file at the path (missing, or a directory);
 * any other read failure is thrown. The file system is stubbed: no disk I/O.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const failure = { code: '' };
vi.mock('fs', () => ({
  readFileSync: (p: string) => {
    if (p === '/ok.ts') return 'export const a = 1;';
    throw Object.assign(new Error(`${failure.code}: ${p}`), { code: failure.code });
  },
}));

const { readText } = await import('./readText.js');

describe('readText', () => {
  beforeEach(() => { failure.code = ''; });

  it('returns the text of a file', () => {
    expect(readText('/ok.ts')).toBe('export const a = 1;');
  });

  it('returns null for a missing path, a non-directory parent, or a directory', () => {
    for (const code of ['ENOENT', 'ENOTDIR', 'EISDIR']) {
      failure.code = code;
      expect(readText('/src/types'), code).toBeNull();
    }
  });

  it('throws a failure to read a file that is there', () => {
    failure.code = 'EACCES';
    expect(() => readText('/secret.ts')).toThrow('EACCES');
  });
});
