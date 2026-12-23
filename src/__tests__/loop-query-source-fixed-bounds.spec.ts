/**
 * loop-query does not report a TypeScript loop over an array fixed in the
 * source: a `const` bound to an array literal the file never writes, as an
 * inline `[a, b]` already was (and as Go's named literal slices already were).
 * Its items are written out, so it runs a known number of times, not once per
 * item of some data. A count is different: a constant can be large
 * (`i < 1000`), so a counting loop stays reported, as does one read from data.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initParsers, initializeLanguages } from '../languages/index.js';
import { runLoopQueriesSlice } from '../phase/runner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

/** The lines loop-query reports in one file. */
async function loopQueryLines(path: string, content: string): Promise<number[]> {
  const fresh = await runLoopQueriesSlice([{ path, content }], undefined, 'sqlite');
  return fresh.filter((f) => f.ruleId === 'loop-query').map((f) => f.line);
}

describe('loop-query: repetition fixed by the source', () => {
  it('a TypeScript const array spread from data is read from data', async () => {
    const code = `const db: D1Database = getDb();

export async function retire(obsolete: Map<string, number>) {
  const ids = [...obsolete.keys()];
  for (const id of ids) {
    await db.prepare('UPDATE builds SET active = 0 WHERE id = ?').bind(id).run();
  }
}
`;
    expect(await loopQueryLines('retire.ts', code)).toHaveLength(1);
  });

  it('an inline array literal that spreads data is read from data', async () => {
    const code = `const db: D1Database = getDb();

export async function nominate(cited: string[]) {
  for (const id of [...new Set(cited)]) {
    await db.prepare('INSERT INTO nominations (id) VALUES (?)').bind(id).run();
  }
}
`;
    expect(await loopQueryLines('nominate.ts', code)).toHaveLength(1);
  });

  it('a TypeScript loop over a module const array is not reported', async () => {
    const code = `const db: D1Database = getDb();
const ROLES = ['tank', 'damage', 'support'] as const;

export async function byRole() {
  for (const r of ROLES) {
    await db.prepare('SELECT 1 FROM t WHERE r = ?').bind(r).first();
  }
}
`;
    expect(await loopQueryLines('roles.ts', code)).toEqual([]);
  });

  it('a TypeScript const array the file pushes into is read from data', async () => {
    const code = `const db: D1Database = getDb();
const ROLES = ['tank'];
ROLES.push(readRole());

export async function byRole() {
  for (const r of ROLES) {
    await db.prepare('SELECT 1 FROM t WHERE r = ?').bind(r).first();
  }
}
`;
    expect(await loopQueryLines('roles-pushed.ts', code)).toHaveLength(1);
  });

  it('a TypeScript count capped by a const is still reported', async () => {
    const code = `const db: D1Database = getDb();
const MAX = 36;

export async function drain() {
  let done = false;
  for (let i = 0; i < MAX && !done; i++) {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM jobs').first();
    done = row.n === 0;
  }
}
`;
    expect(await loopQueryLines('drain.ts', code)).toHaveLength(1);
  });

  it('a count read from data is still reported', async () => {
    const code = `const db: D1Database = getDb();

export async function load(rows: Array<{ id: string }>) {
  for (let i = 0; i < rows.length; i++) {
    await db.prepare('SELECT * FROM t WHERE id = ?').bind(rows[i].id).first();
  }
}
`;
    expect(await loopQueryLines('rows.ts', code)).toHaveLength(1);
  });
});
