/**
 * missing-org-filter on a query that deliberately walks every tenant: its
 * function has no tenant value in scope and its WHERE picks rows by no value a
 * caller supplies (eviction, stale sweeps, exports). Reported severe, not
 * critical, with wording that says what was seen and what to do either way.
 * A function with a tenant value in scope, or a lookup by a caller's key,
 * stays critical.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { buildDataAccessCalls } from '../phase/runner.js';
import { dataAccessRules } from '../phase/rules/dataAccess.js';
import type { Finding, ResolutionFact } from '../phase/types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const column = (name: string, primaryKey = false) => ({ name, primaryKey, unique: false, notNull: true, foreignKey: null });

/** `snapshots` (keyed by id) and `work`, both tenant-scoped by tenant_id. */
const CATALOG: ResolutionFact = {
  tables: [
    { name: 'snapshots', source: 'schema.sql', columns: [column('id', true), column('tenant_id'), column('updated_at'), column('last_accessed_at')] },
    { name: 'work', source: 'schema.sql', columns: [column('id', true), column('tenant_id'), column('state')] },
  ],
  aliases: {}, classes: [], interfaces: [],
};

/** The missing-org-filter findings for Go functions in package store. */
async function findings(body: string[]): Promise<Finding[]> {
  const source = ['package store', '', 'import ("context"; "database/sql"; "time")', '', ...body].join('\n');
  const produced = await buildDataAccessCalls([{ path: '/app/store/snapshots.go', content: source }], 'postgresql');
  const rule = dataAccessRules.find((r) => r.id === 'missing-org-filter');
  if (!rule) throw new Error('missing-org-filter is not registered');
  return [...rule.analyze({
    facts: { 'data-access-calls': produced, resolution: CATALOG },
    formats: ['go'] as const,
    thresholds: { orgFilterTables: ['snapshots', 'work'] },
  })];
}

describe('missing-org-filter: a query that runs across every tenant', () => {
  it('a range-only delete with no tenant in scope is severe and says it spans every tenant', async () => {
    const out = await findings([
      'func DeleteIdle(ctx context.Context, db *sql.DB, idleFor time.Duration) error {',
      '\t_, err := db.ExecContext(ctx, `DELETE FROM snapshots WHERE last_accessed_at < NOW() - $1::interval AND updated_at < NOW() - $1::interval`, idleFor)',
      '\treturn err',
      '}',
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].severity).toBe('severe');
    expect(out[0].message).toMatch(/^DELETE on snapshots runs across every tenant: DeleteIdle has no tenant value and filters only by last_accessed_at, updated_at\./);
    expect(out[0].message).toMatch(/deliberate maintenance or an export, that is expected; if it serves one tenant, pass the tenant in/);
    expect(out[0].resolution?.summary).not.toMatch(/primary key/);
  });

  it('a sweep that returns each row\'s tenant is not reported at all', async () => {
    const out = await findings([
      'func ListStale(ctx context.Context, db *sql.DB, age string) (*sql.Rows, error) {',
      '\treturn db.QueryContext(ctx, `SELECT tenant_id, id FROM snapshots WHERE updated_at < NOW() - $1::interval`, age)',
      '}',
    ]);
    expect(out).toEqual([]);
  });

  it('a tenant value in scope keeps the finding critical', async () => {
    const out = await findings([
      'func ClaimWork(ctx context.Context, db *sql.DB, tenant string) (int, error) {',
      '\tvar n int',
      '\terr := db.QueryRowContext(ctx, `SELECT count(*) FROM work WHERE state = \'running\'`).Scan(&n)',
      '\treturn n, err',
      '}',
    ]);
    expect(out.map((f) => f.severity)).toEqual(['critical']);
  });

  it('a lookup by a caller-supplied key stays critical and names the primary key', async () => {
    const out = await findings([
      'func Get(ctx context.Context, db *sql.DB, id string) (string, error) {',
      '\tvar at string',
      '\terr := db.QueryRowContext(ctx, `SELECT updated_at FROM snapshots WHERE id = $1`, id).Scan(&at)',
      '\treturn at, err',
      '}',
    ]);
    expect(out.map((f) => f.severity)).toEqual(['critical']);
    expect(out[0].resolution?.summary).toMatch(/not just by primary key/);
  });
});
