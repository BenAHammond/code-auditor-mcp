/**
 * loop-query does not report a poll: a loop that waits at the top level of
 * every pass (`await sleep(ms)`, `await step.sleep(…)`, Go `time.Sleep(d)`,
 * `<-ticker.C`) before re-reading a status. It repeats once per wait, not once
 * per item, and its query cannot be batched. A wait only on an error path (a
 * retry backoff in a `catch` or `if err != nil`) does not make a loop a poll.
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

describe('loop-query: a poll loop repeats per wait, not per item', () => {
  it('TypeScript poll: a counting loop that awaits sleep each pass is not reported', async () => {
    const code = `const db: D1Database = getDb();
const MAX = 12;

export async function waitForDrain() {
  let done = false;
  for (let i = 0; i < MAX && !done; i++) {
    await sleep(5000);
    const r = await db.prepare('SELECT COUNT(*) AS n FROM jobs').first();
    done = r.n === 0;
  }
}
`;
    expect(await loopQueryLines('poll.ts', code)).toEqual([]);
  });

  it('TypeScript poll: a workflow step.sleep each pass is not reported', async () => {
    const code = `const db: D1Database = getDb();

export async function run(step: WorkflowStep, runId: string) {
  let done = false;
  for (let i = 0; i < 20 && !done; i++) {
    await step.sleep('wait', '5 minutes');
    const r = await db.prepare('SELECT COUNT(*) AS n FROM jobs WHERE run_id = ?').bind(runId).first();
    done = r.n === 0;
  }
}
`;
    expect(await loopQueryLines('workflow.ts', code)).toEqual([]);
  });

  it('Go poll: a counting loop that calls time.Sleep each pass is not reported', async () => {
    const code = `package jobs

import (
	"database/sql"
	"time"
)

func WaitForDrain(db *sql.DB, maxTries int) {
	var n int
	for i := 0; i < maxTries; i++ {
		time.Sleep(time.Second)
		db.QueryRow("SELECT COUNT(*) FROM jobs").Scan(&n)
	}
}
`;
    expect(await loopQueryLines('poll.go', code)).toEqual([]);
  });

  it('a backoff only on error is not a poll: still reported', async () => {
    const code = `const db: D1Database = getDb();

export async function load(ids: string[]) {
  for (const id of ids) {
    try {
      await db.prepare('SELECT * FROM t WHERE id = ?').bind(id).first();
    } catch {
      await sleep(100);
    }
  }
}
`;
    expect(await loopQueryLines('backoff.ts', code)).toHaveLength(1);
  });
});
