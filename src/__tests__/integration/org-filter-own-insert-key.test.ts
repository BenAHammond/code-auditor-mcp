/**
 * missing-org-filter on an UPDATE keyed by the id of a row the same function
 * just created through another function, `entry, err := r.base.CreateInTx(…)`
 * then `UPDATE t … WHERE id = $2` with `entry.ID`, where CreateInTx inserts
 * into the same table with the tenant column set. Only the new row can be
 * reached, so the UPDATE is not a cross-tenant write. The same UPDATE keyed by
 * a parameter still fires.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const SCHEMA = [
  'CREATE TABLE audit_entries (',
  '  id BIGSERIAL PRIMARY KEY,',
  '  tenant_id UUID NOT NULL,',
  '  body TEXT NOT NULL,',
  '  checksum TEXT',
  ');',
].join('\n');

/** Base repository: inserts the row with its tenant and returns it. */
const BASE = (tenantColumns: string) => [
  'package store',
  '',
  'import (',
  '\t"context"',
  '\t"database/sql"',
  ')',
  '',
  '// Entry is one stored row.',
  'type Entry struct{ ID int64 }',
  '',
  '// Base inserts entries.',
  'type Base struct{ db *sql.DB }',
  '',
  '// CreateInTx inserts an entry for a tenant inside tx.',
  'func (b *Base) CreateInTx(ctx context.Context, tx *sql.Tx, tenant, body string) (*Entry, error) {',
  '\te := &Entry{}',
  `\terr := tx.QueryRowContext(ctx, "INSERT INTO audit_entries (${tenantColumns}) VALUES ($1, $2) RETURNING id", tenant, body).Scan(&e.ID)`,
  '\treturn e, err',
  '}',
].join('\n');

/** The Go error return the wrapper repeats after each failing step. */
const RETURN_ERR = '\t\treturn nil, err';

/** Wrapper: creates through Base, then stamps the row; and a by-id stamp. */
const WRAPPER = [
  'package store',
  '',
  'import (',
  '\t"context"',
  '\t"database/sql"',
  ')',
  '',
  '// Chained stamps entries after creating them.',
  'type Chained struct {',
  '\tbase *Base',
  '\tdb   *sql.DB',
  '}',
  '',
  '// Create inserts an entry and stamps its checksum in one transaction.',
  'func (r *Chained) Create(ctx context.Context, tenant, body string) (*Entry, error) {',
  '\ttx, err := r.db.BeginTx(ctx, nil)',
  '\tif err != nil {',
  RETURN_ERR,
  '\t}',
  '\tentry, err := r.base.CreateInTx(ctx, tx, tenant, body)',
  '\tif err != nil {',
  RETURN_ERR,
  '\t}',
  '\tif _, err = tx.ExecContext(ctx, "UPDATE audit_entries SET checksum = $1 WHERE id = $2", "sum", entry.ID); err != nil {',
  RETURN_ERR,
  '\t}',
  '\treturn entry, tx.Commit()',
  '}',
  '',
  '// Stamp sets the checksum of the entry a caller names.',
  'func (r *Chained) Stamp(ctx context.Context, tx *sql.Tx, id int64) error {',
  '\t_, err := tx.ExecContext(ctx, "UPDATE audit_entries SET checksum = $1 WHERE id = $2", "sum", id)',
  '\treturn err',
  '}',
].join('\n');

/** The missing-org-filter findings in wrapper.go as `line severity`. */
async function wrapperFindings(tenantColumns: string): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-own-insert-key-'));
  try {
    await mkdir(join(dir, 'migrations'));
    await mkdir(join(dir, 'store'));
    await writeFile(join(dir, 'go.mod'), 'module example.com/app\n\ngo 1.22\n');
    await writeFile(join(dir, '.codeauditor.json'), JSON.stringify({ databaseType: 'postgresql' }));
    await writeFile(join(dir, 'migrations', '001_init.sql'), SCHEMA);
    await writeFile(join(dir, 'store', 'base.go'), BASE(tenantColumns));
    await writeFile(join(dir, 'store', 'wrapper.go'), WRAPPER);
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    return Object.values(result.analyzerResults ?? {})
      .flatMap((a) => a.violations ?? [])
      .filter((v) => v.rule === 'missing-org-filter' && String(v.file).endsWith('wrapper.go'))
      .map((v) => `${v.line} ${v.severity}`)
      .sort();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('missing-org-filter: a key of a row this function just created', () => {
  it('an UPDATE by the id another function just inserted with its tenant is not reported, a caller-supplied id still is', async () => {
    expect(await wrapperFindings('tenant_id, body')).toEqual(['32 critical']);
  });

  it('an UPDATE by the id of a row inserted without its tenant is still reported', async () => {
    expect(await wrapperFindings('body, checksum')).toEqual(['24 critical', '32 critical']);
  });
});
