import { describe, it, expect } from 'vitest';
import { isPackageSpecifier } from './moduleSpecifier.js';

describe('isPackageSpecifier', () => {
  it('reads registry packages and runtime built-ins as packages', () => {
    for (const s of ['react', 'drizzle-orm/pg-core', '@scope/pkg', '@scope/pkg/sub/path', 'node:fs', 'lodash.merge', 'JSONStream']) {
      expect(isPackageSpecifier(s), s).toBe(true);
    }
  });
  it('reads relative paths and alias conventions as project code', () => {
    for (const s of ['./db', '../lib/db', '/abs/db', '@/lib/db', '~/lib/db', '#internal/db']) {
      expect(isPackageSpecifier(s), s).toBe(false);
    }
  });
});
