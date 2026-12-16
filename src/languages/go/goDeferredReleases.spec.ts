import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../index.js';
import { parseOne } from '../../phase/runner.js';
import { extractFunctionIndex } from '../../phase/functionIndex.js';
import { mineReceiverPairsFromFacts } from '../../conventions/conventionMiner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

async function releases(body: string) {
  const content = `package p\n\nimport "log"\n\nfunc f(s *S, db *DB) {\n${body}\n}\n`;
  const file = (await parseOne({ path: 'p.go', content }))!;
  return extractFunctionIndex(file)[0].deferredReleases;
}

describe('goDeferredReleases', () => {
  it('pairs a deferred call with the methods called on its receiver before it', async () => {
    expect(await releases('s.mu.Lock()\ndefer s.mu.Unlock()\ns.mu.TryLock()')).toEqual([
      { receiver: 's.mu', method: 'Unlock', after: ['Lock'] },
    ]);
  });

  it('a method used after the defer is not what it releases', async () => {
    expect(await releases('rows := db.Query()\ndefer rows.Close()\nrows.Next()')).toEqual([
      { receiver: 'rows', method: 'Close', after: [] },
    ]);
  });

  it('reads the body of a deferred function literal', async () => {
    expect(await releases('tx := db.Begin()\ntx.Exec()\ndefer func() { tx.Rollback() }()')).toEqual([
      { receiver: 'tx', method: 'Rollback', after: ['Exec'] },
    ]);
  });

  it('ignores a goroutine body and package-qualified calls', async () => {
    expect(await releases('go func() { s.mu.Lock(); defer s.mu.Unlock() }()\ndefer log.Println()')).toEqual([]);
  });
});

describe('mineReceiverPairsFromFacts', () => {
  const config = { minCorpus: 3, pairConfidence: 0.7 } as never;
  const lockFn = (id: number, unlock: boolean) => ({
    id, file_path: 'a.go', line_number: id, imported: [],
    calls: unlock ? ['s.mu.Lock', 's.mu.Unlock'] : ['s.mu.Lock'],
    deferredReleases: unlock ? [{ receiver: 's.mu', method: 'Unlock', after: ['Lock'] }] : [],
  });

  it('mines .Lock -> .Unlock from deferred releases only, never the reverse', () => {
    const mined = mineReceiverPairsFromFacts([1, 2, 3, 4].map((i) => lockFn(i, i !== 4)), config);
    expect(mined.map((c) => [c.antecedent, c.consequent, c.support, c.total_cases])).toEqual([['.Lock', '.Unlock', 3, 4]]);
  });

  it('a pair that is never deferred mines nothing', () => {
    const fns = [1, 2, 3].map((id) => ({
      id, file_path: 'a.go', line_number: id, imported: [], calls: ['conn.Close', 'conn.Next'], deferredReleases: [],
    }));
    expect(mineReceiverPairsFromFacts(fns, config)).toEqual([]);
  });
});
