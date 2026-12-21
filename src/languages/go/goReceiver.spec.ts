/** The receiver `function-index` records for a Go method. */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../index.js';
import { parseOne } from '../../phase/runner.js';
import { fileProducerFor } from '../../phase/producers.js';
import type { FunctionIndexFact } from '../../facts/functionIndex.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

async function receivers(...lines: string[]) {
  const parsed = (await parseOne({ path: '/p/a.go', content: ['package a', '', ...lines].join('\n') }))!;
  const facts = fileProducerFor('function-index', 'go')!.process(parsed) as FunctionIndexFact[];
  return facts.map((f) => [f.name, f.receiver ?? null]);
}

describe('a Go method records its receiver in function-index', () => {
  it('reads pointer, value and generic receivers as the declared type', async () => {
    expect(await receivers('func (s *Service) A() {}', 'func (s Service) B() {}', 'func (l *List[T]) C() {}')).toEqual([
      ['A', { name: 's', type: 'Service' }],
      ['B', { name: 's', type: 'Service' }],
      ['C', { name: 'l', type: 'List' }],
    ]);
  });

  it('has no variable for an unnamed or blank receiver, and no receiver for a function', async () => {
    expect(await receivers('func (Service) A() {}', 'func (_ *Service) B() {}', 'func C() {}')).toEqual([
      ['A', { name: null, type: 'Service' }],
      ['B', { name: null, type: 'Service' }],
      ['C', null],
    ]);
  });
});
