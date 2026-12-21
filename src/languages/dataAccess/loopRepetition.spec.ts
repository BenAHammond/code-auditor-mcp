import { describe, it, expect } from 'vitest';
import { statementIsABatch } from './loopRepetition.js';

describe('statementIsABatch', () => {
  it('reads a LIMITed page', () => {
    expect(statementIsABatch('SELECT id FROM projects WHERE id > $1 ORDER BY id LIMIT $2', 'postgresql')).toBe(true);
  });

  it('reads a page whose table is a spliced value', () => {
    expect(statementIsABatch('SELECT id, ? FROM ? WHERE id > $1 ORDER BY id LIMIT $2', 'postgresql')).toBe(true);
  });

  it('a single-row lookup through a spliced table is not a batch', () => {
    expect(statementIsABatch('SELECT id FROM ? WHERE id = $1 LIMIT 1', 'postgresql')).toBe(false);
  });

  it('unknown or unparseable SQL is not a batch', () => {
    expect(statementIsABatch(null, 'postgresql')).toBe(false);
    expect(statementIsABatch('SELECT FROM WHERE ?', 'postgresql')).toBe(false);
  });
});
