/**
 * missing-org-filter on a primary-key lookup whose key the same function read
 * under a tenant filter: `SELECT id FROM t WHERE tenant_id=$1 …` scanned into
 * `id`, then `SELECT … FROM t WHERE id=$1`. The lookup can only reach that
 * tenant's row. A key from a parameter, or scanned from an unscoped read,
 * still needs the tenant predicate.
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

/** `orders` is tenant-scoped (tenant_id) and keyed by `id`. */
const CATALOG: ResolutionFact = {
  tables: [{
    name: 'orders',
    source: 'schema.sql',
    columns: ['id', 'tenant_id', 'name', 'state'].map((name) => ({
      name, primaryKey: name === 'id', unique: false, notNull: true, foreignKey: null,
    })),
  }],
  aliases: {}, classes: [], interfaces: [],
};

/** The missing-org-filter findings for one Go function body in package store. */
async function findings(body: string[]): Promise<Finding[]> {
  const source = ['package store', '', 'import ("context"; "database/sql")', '', ...body].join('\n');
  const produced = await buildDataAccessCalls([{ path: '/app/store/orders.go', content: source }], 'postgresql');
  const rule = dataAccessRules.find((r) => r.id === 'missing-org-filter');
  if (!rule) throw new Error('missing-org-filter is not registered');
  return [...rule.analyze({
    facts: { 'data-access-calls': produced, resolution: CATALOG },
    formats: ['go'] as const,
    thresholds: { orgFilterTables: ['orders'] },
  })];
}

/** Fixture lines most functions share. */
const DECLARE = '\tvar id, name string';
const BAIL = '\tif err != nil { return "", err }';
const RETURN = '\treturn name, err';
const LOOKUP = '\terr = tx.QueryRowContext(ctx, "SELECT name FROM orders WHERE id = $1", id).Scan(&name)';

describe('missing-org-filter: a key lookup by an id read under a tenant filter', () => {
  it('an id scanned from a tenant-filtered read is not reported', async () => {
    const out = await findings([
      'func Latest(ctx context.Context, tx *sql.Tx, tenant string) (string, error) {',
      DECLARE,
      '\terr := tx.QueryRowContext(ctx, "SELECT id FROM orders WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1", tenant).Scan(&id)',
      BAIL,
      LOOKUP,
      RETURN,
      '}',
    ]);
    expect(out).toEqual([]);
  });

  it('a caller-supplied id is still reported', async () => {
    const out = await findings([
      'func ByID(ctx context.Context, tx *sql.Tx, id string) (string, error) {',
      '\tvar name string',
      '\tvar err error',
      LOOKUP,
      RETURN,
      '}',
    ]);
    expect(out.map((f) => f.line)).toEqual([8]);
  });

  it('an id scanned from a read with no tenant filter is still reported', async () => {
    const out = await findings([
      'func ByName(ctx context.Context, tx *sql.Tx, n string) (string, error) {',
      DECLARE,
      '\terr := tx.QueryRowContext(ctx, "SELECT id FROM orders WHERE name = $1", n).Scan(&id)',
      BAIL,
      LOOKUP,
      RETURN,
      '}',
    ]);
    expect(out.map((f) => f.line)).toEqual([7, 9]);
  });

  it('an id scanned, then reassigned from a parameter, is still reported', async () => {
    const out = await findings([
      'func Mixed(ctx context.Context, tx *sql.Tx, tenant, other string) (string, error) {',
      DECLARE,
      '\terr := tx.QueryRowContext(ctx, "SELECT id FROM orders WHERE tenant_id = $1", tenant).Scan(&id)',
      '\tif other != "" { id = other }',
      LOOKUP,
      RETURN,
      '}',
    ]);
    expect(out.map((f) => f.line)).toEqual([9]);
  });

  it('a key read by a lookup that is itself exempt is exempt too', async () => {
    const out = await findings([
      'func Chain(ctx context.Context, tx *sql.Tx, tenant string) (string, error) {',
      '\tvar id, next, name string',
      '\terr := tx.QueryRowContext(ctx, "SELECT id FROM orders WHERE tenant_id = $1 LIMIT 1", tenant).Scan(&id)',
      BAIL,
      '\terr = tx.QueryRowContext(ctx, "SELECT state FROM orders WHERE id = $1", id).Scan(&next)',
      BAIL,
      '\terr = tx.QueryRowContext(ctx, "SELECT name FROM orders WHERE id = $1", next).Scan(&name)',
      RETURN,
      '}',
    ]);
    expect(out).toEqual([]);
  });
});
