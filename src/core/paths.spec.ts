import { describe, expect, it } from 'vitest';
import * as path from 'node:path';
import { parentDirectory } from './paths.js';

describe('parentDirectory', () => {
  it('matches POSIX dirname for file paths', () => {
    for (const f of ['/a/b/c.ts', 'a/b.go', 'c.lua', '/root.ts', 'x/y/z/w.tsx', './rel/f.ts', '../up/f.ts']) {
      expect(parentDirectory(f)).toBe(path.posix.dirname(f));
    }
  });
});
