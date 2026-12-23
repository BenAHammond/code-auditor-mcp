/**
 * Table references read through the adapter's call and construction shape:
 * a collection facade built over a literal table name, `this`-rooted member
 * chains, and whether a call is the outermost of its chain.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../index.js';
import { parseOne } from '../../phase/runner.js';
import { extractCollectionAdapterRefs, extractQueryBuilderRefs } from './tableReferences.js';
import { receiverIsThisRooted } from './dataAccessSyntax.js';

/** Parse one file, failing the test when it does not parse. */
async function parsed(path: string, content: string) {
  const file = await parseOne({ path, content });
  if (!file) throw new Error(`${path} did not parse`);
  return file;
}

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('extractCollectionAdapterRefs', () => {
  it('reads the literal table a collection facade is built over', async () => {
    const file = await parsed('repo.ts', `
const tasks = new SqliteCollectionAdapter(this.db, 'project_tasks');
const other = new Map(db, 'not_a_table');
const dynamic = new SqliteCollectionAdapter(db, name);
`);
    const refs = extractCollectionAdapterRefs(file.ast, file.adapter, file.source);
    expect(refs.map((r) => [r.table, r.type, r.origin, r.context])).toEqual([
      ['project_tasks', 'select', 'collection-adapter', "new SqliteCollectionAdapter(…, 'project_tasks')"],
    ]);
  });
});

describe('receiverIsThisRooted', () => {
  it('is true for a chain rooted at this, false for one rooted at a name', async () => {
    const file = await parsed('svc.ts', 'this.env.DB.prepare(q);\ndb.env.prepare(q);\n');
    const callees = file.adapter.findNodes(file.ast, { custom: (n) => file.adapter.callTarget(n) !== null })
      .flatMap((call) => file.adapter.callTarget(call)?.callee ?? []);
    expect(callees.map((c) => receiverIsThisRooted(c, file.adapter))).toEqual([true, false]);
  });
});

describe('extractQueryBuilderRefs', () => {
  it('records a fluent chain once, at its outermost call', async () => {
    const file = await parsed('q.ts', "await knex('users as u').where({ id }).select('name');\n");
    const refs = extractQueryBuilderRefs(file.ast, file.adapter, file.source);
    expect(refs.map((r) => [r.table, r.context])).toEqual([['users', 'knex(users)']]);
  });
});
