/**
 * loop-query treats a loop the same whether its query is written in the loop
 * or reached through a helper call: a loop whose own body makes an LLM call (a
 * sequential pipeline step) or acks a queue message (a consumer of independent
 * jobs) is exempt either way. A plain loop calling a querying helper is still
 * reported, at the call.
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

const SAVE = `const db: D1Database = getDb();

async function save(id: string): Promise<void> {
  await db.prepare('UPDATE t SET s = 1 WHERE id = ?').bind(id).run();
}
`;

describe('loop-query: a call-through finding gets the exemptions a direct query gets', () => {
  it('an LLM pipeline loop calling a querying helper is not reported', async () => {
    const code = `${SAVE}
export async function run(ids: string[], model: LanguageModel) {
  for (const id of ids) {
    await summarize({ model, id });
    await save(id);
  }
}
`;
    expect(await loopQueryLines('pipeline.ts', code)).toEqual([]);
  });

  it('a queue consumer calling a querying helper is not reported', async () => {
    const code = `${SAVE}
export async function consume(batch: MessageBatch<{ id: string }>) {
  for (const msg of batch.messages) {
    await save(msg.body.id);
    msg.ack();
  }
}
`;
    expect(await loopQueryLines('consumer.ts', code)).toEqual([]);
  });

  it('Go: an LLM pipeline loop calling a querying helper is not reported, a plain one is', async () => {
    const helper = `package jobs

import (
	"context"
	"database/sql"
)

func save(ctx context.Context, db *sql.DB, id string) {
	db.ExecContext(ctx, "UPDATE t SET s = 1 WHERE id = ?", id)
}
`;
    const pipeline = `${helper}
func Run(ctx context.Context, db *sql.DB, client *Client, model string, ids []string) {
	for _, id := range ids {
		client.Summarize(ctx, model, id)
		save(ctx, db, id)
	}
}
`;
    const plain = `${helper}
func Run(ctx context.Context, db *sql.DB, ids []string) {
	for _, id := range ids {
		save(ctx, db, id)
	}
}
`;
    expect(await loopQueryLines('pipeline.go', pipeline)).toEqual([]);
    expect(await loopQueryLines('plain.go', plain)).toHaveLength(1);
  });

  it('a plain loop calling a querying helper is still reported at the call', async () => {
    const code = `${SAVE}
export async function run(ids: string[]) {
  for (const id of ids) {
    await save(id);
  }
}
`;
    expect(await loopQueryLines('plain.ts', code)).toEqual([9]);
  });
});
