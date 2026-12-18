/**
 * appendAll appends item by item. `target.push(...items)` passes every item as
 * a call argument, which overflows the stack for a large generated file's facts
 * (the end-to-end case is src/__tests__/stress/large-generated-file.test.ts).
 */
import { describe, it, expect } from 'vitest';
import { appendAll } from './phaseModel.js';

describe('appendAll', () => {
  it('appends a million items, past any call-argument (spread) limit, in order', () => {
    const items = Array.from({ length: 1_000_000 }, (_, i) => i);
    const target = [-1];
    appendAll(target, items);
    expect(target.length).toBe(1_000_001);
    expect(target[1]).toBe(0);
    expect(target[1_000_000]).toBe(999_999);
  });

  it('the spread form it replaces does overflow at that size (the regression it guards)', () => {
    const items = Array.from({ length: 1_000_000 }, (_, i) => i);
    expect(() => [].push(...(items as never[]))).toThrow(RangeError);
  });
});
