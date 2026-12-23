/**
 * loop-query's LLM name signal reads whole words: an action word sitting inside
 * another word (`thesis` in `synthesisParentOf`) is not an LLM call. And the
 * call a finding reports, which reaches a query, cannot make its own loop an
 * LLM pipeline step; an LLM call beside it still does.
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

const HELPERS = `const db: D1Database = getDb();

async function synthesisParentOf(id: string) {
  return db.prepare('SELECT parent FROM jobs WHERE id = ?').bind(id).first();
}
async function enqueueThesisJob(slug: string) {
  await db.prepare('INSERT INTO jobs (slug) VALUES (?)').bind(slug).run();
}
async function save(id: string) {
  await db.prepare('UPDATE t SET s = 1 WHERE id = ?').bind(id).run();
}
`;

describe('loop-query: the LLM name signal reads whole words', () => {
  it('an action word inside another word is not an LLM call', async () => {
    const code = `${HELPERS}
export async function run(ids: string[]) {
  for (const id of ids) {
    await synthesisParentOf(id);
  }
}
`;
    expect(await loopQueryLines('synthesis.ts', code)).toEqual([15]);
  });

  it('a call with an action word inside another word does not exempt the loop beside it', async () => {
    const code = `${HELPERS}
export async function run(ids: string[]) {
  for (const id of ids) {
    const plan = synthesisPlan(id);
    await save(plan.id);
  }
}
`;
    expect(await loopQueryLines('beside.ts', code)).toEqual([16]);
  });

  it('the reported call cannot exempt its own loop', async () => {
    const code = `${HELPERS}
export async function run(slugs: string[]) {
  for (const s of slugs) {
    await enqueueThesisJob(s);
  }
}
`;
    expect(await loopQueryLines('enqueue.ts', code)).toEqual([15]);
  });

  it('the reported call that hands over a model client still exempts its loop', async () => {
    const code = `${HELPERS}
async function processHero(model: LanguageModel, slug: string) {
  await db.prepare('INSERT INTO builds (slug) VALUES (?)').bind(slug).run();
}

export async function run(model: LanguageModel, slugs: string[]) {
  for (const s of slugs) {
    await processHero(model, s);
  }
}
`;
    expect(await loopQueryLines('client.ts', code)).toEqual([]);
  });

  it('a real LLM call beside the helper still exempts', async () => {
    const code = `${HELPERS}
export async function run(ids: string[]) {
  for (const id of ids) {
    await thesisEngine(id);
    await save(id);
  }
}
`;
    expect(await loopQueryLines('engine.ts', code)).toEqual([]);
  });
});
