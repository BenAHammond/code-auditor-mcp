/**
 * loop-query's LLM signal treats `model` as a client name. A name the file
 * binds to an imported package (`…/internal/model`, `import * as model`) holds
 * no client: `model.KindAdmin` passed to a call does not make the loop an LLM
 * pipeline. A `model` parameter still does.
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
  // D1's prepare/bind/run is SQLite; the Go fixtures' database/sql works under either.
  const fresh = await runLoopQueriesSlice([{ path, content }], undefined, path.endsWith('.ts') ? 'sqlite' : 'postgres');
  return fresh.filter((f) => f.ruleId === 'loop-query').map((f) => f.line);
}

describe('loop-query: a package named like a client is not a client', () => {
  it('a Go package named model is not a client', async () => {
    const code = `package svc

import (
	"context"
	"database/sql"

	"example.com/app/internal/model"
)

func record(ctx context.Context, kind model.Kind, id string) {}

func run(ctx context.Context, db *sql.DB, ids []string) {
	for _, id := range ids {
		record(ctx, model.KindAdmin, id)
		db.ExecContext(ctx, "UPDATE t SET s = 1 WHERE id = $1", id)
	}
}
`;
    expect(await loopQueryLines('svc.go', code)).toEqual([15]);
  });

  it('a TypeScript namespace import is not a client', async () => {
    const code = `import * as model from './model';
const db: D1Database = getDb();

export async function run(ids: string[]) {
  for (const id of ids) {
    record(model.KIND, id);
    await db.prepare('UPDATE t SET s = 1 WHERE id = ?').bind(id).run();
  }
}
`;
    expect(await loopQueryLines('ns.ts', code)).toEqual([7]);
  });

  it('a model parameter is still a client', async () => {
    const code = `package svc

import (
	"context"
	"database/sql"
)

func run(ctx context.Context, db *sql.DB, model Client, ids []string) {
	for _, id := range ids {
		summarize(ctx, model, id)
		db.ExecContext(ctx, "UPDATE t SET s = 1 WHERE id = $1", id)
	}
}
`;
    expect(await loopQueryLines('param.go', code)).toEqual([]);
  });
});
