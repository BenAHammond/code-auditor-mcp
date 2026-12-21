/**
 * The concurrency judgments over plain facts alone: no parser, no language.
 * The `scope` a reader supplies decides which methods belong to one type.
 */

import { describe, it, expect } from 'vitest';
import type { ConcurrencyPrimitivesFact, ReceiverAccess } from '../facts/concurrency.js';
import { unguardedAccesses } from './guardedFields.js';
import { goroutineMapWrites } from './concurrentMapWrites.js';

function method(name: string, access: Partial<ReceiverAccess>, scope = 'pkg'): ConcurrencyPrimitivesFact {
  return {
    file: `${scope}/store.go`, name, line: 1, hasGo: false, hasSync: false, races: [], scope,
    access: { receiver: { name: 's', type: 'Store' }, fields: [], locks: [], unlocks: [], selfCalls: [], mapWrites: [], goroutines: [], ...access },
  };
}

const locked = (name: string) => method(name, { fields: ['count'], locks: ['mu'], unlocks: ['mu'] });

describe('unguardedAccesses', () => {
  it('reports the method touching a field most methods guard with a lock', () => {
    const facts = [locked('Inc'), locked('Dec'), locked('Get'), method('Reset', { fields: ['count'] })];
    expect(unguardedAccesses(facts).map((u) => `${u.method.name} ${u.field} ${u.lock} ${u.held}/${u.total}`))
      .toEqual(['Reset count mu 3/4']);
  });

  it('does not join methods of a same-named type in another scope', () => {
    const facts = [locked('Inc'), locked('Dec'), locked('Get'), method('Reset', { fields: ['count'] }, 'other')];
    expect(unguardedAccesses(facts)).toEqual([]);
  });

  it('needs enough holders before a lock counts as the guard', () => {
    const facts = [locked('Inc'), locked('Dec'), method('Reset', { fields: ['count'] })];
    expect(unguardedAccesses(facts)).toEqual([]);
  });
});

describe('goroutineMapWrites', () => {
  it('reports a goroutine reaching an unlocked map write that another method also makes', () => {
    const facts = [
      method('Start', { goroutines: [{ line: 10, writes: [], calls: ['put'] }] }),
      method('put', { mapWrites: [{ field: 'cache', line: 20, locked: false }] }),
      method('Clear', { mapWrites: [{ field: 'cache', line: 30, locked: true }] }),
    ];
    expect(goroutineMapWrites(facts).map((w) => `${w.method.name}:${w.goLine} ${w.field} via ${w.via} also ${w.otherWriter}`))
      .toEqual(['Start:10 cache via put also Clear']);
  });

  it('ignores a write made under the lock', () => {
    const facts = [
      method('Start', { goroutines: [{ line: 10, writes: [], calls: ['put'] }] }),
      method('put', { mapWrites: [{ field: 'cache', line: 20, locked: true }] }),
      method('Clear', { mapWrites: [{ field: 'cache', line: 30, locked: true }] }),
    ];
    expect(goroutineMapWrites(facts)).toEqual([]);
  });
});
