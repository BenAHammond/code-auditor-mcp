/**
 * withoutNonDbPackageRoots: only a root imported from a declared non-database
 * package stops counting as DB activity.
 */
import { describe, it, expect } from 'vitest';
import { withoutNonDbPackageRoots } from './receiverConsumers.js';

const bindings = new Map<string, any>([
  ['expect', { kind: 'import', source: 'vitest', importKind: 'named' }],
  ['db', { kind: 'import', source: 'better-sqlite3', importKind: 'default' }],
]);

describe('withoutNonDbPackageRoots', () => {
  it('drops a root imported from a declared non-database package', () => {
    const kept = withoutNonDbPackageRoots(new Set(['expect']), bindings as any, new Map(), new Set(['vitest', 'better-sqlite3']));
    expect([...kept]).toEqual([]);
  });

  it('keeps a root no import binds (trxClient reached through this)', () => {
    const kept = withoutNonDbPackageRoots(new Set(['trxClient']), bindings as any, new Map(), new Set(['vitest']));
    expect([...kept]).toEqual(['trxClient']);
  });

  it('keeps a root imported from a database package', () => {
    const kept = withoutNonDbPackageRoots(new Set(['db']), bindings as any, new Map(), new Set(['vitest', 'better-sqlite3']));
    expect([...kept]).toEqual(['db']);
  });
});
