/**
 * missing-org-filter on a primary-key lookup whose id was scanned from a
 * stored-function call given the function's tenant value:
 * `made := Made{Name: name}`, `SELECT make_row($1, $2)` with (tenant, name)
 * scanned into `made.ID`, then `SELECT counts FROM removals WHERE id = $1` with
 * `made.ID`. The literal leaves ID unset, so the scan is its only write.
 * The lookup is `if err := q(…).Scan(…); …` on a handle whose type comes
 * from outside the audit, where the candidate that reaches the rule is the
 * outer `.Scan`: its bound values are q's, not Scan's destinations.
 * The call scopes the row it returns to that tenant, so the lookup reaches
 * only that tenant's row. A call given no tenant value still leaves the
 * lookup reported.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';

import { initParsers, initializeLanguages } from '../../languages/index.js';
import { auditJson } from '../../../test/hermetic/cliAudit.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const SCHEMA = [
  'CREATE TABLE removals (',
  '  id TEXT PRIMARY KEY,',
  '  tenant_id UUID NOT NULL,',
  '  counts TEXT NOT NULL',
  ');',
].join('\n');

/** The package's types. The store's handle is a type from a package outside
 *  the audit, so its methods' results are not typed: the candidate of
 *  `q(…).Scan(…)` that reaches the rule is the outer `.Scan` call. */
const TYPES = [
  'package store',
  '',
  'import "example.com/platform/dbx"',
  '',
  '// Repo reads rows.',
  'type Repo struct{ db *dbx.Pool }',
  '',
  '// Made is a created row.',
  'type Made struct{ ID, Name, Body string }',
].join('\n');

/** The Go error return after each failing step. */
const RETURN_ERR = '\t\treturn Made{}, err';

/** A repository function that creates a row through a stored function, then reads it by id. */
const REPO = (makeCall: string) => [
  'package store',
  '',
  'import "context"',
  '',
  '// Make creates a row for a tenant and returns it with its body.',
  'func (r *Repo) Make(ctx context.Context, tenant, name string) (Made, error) {',
  '\ttx, err := r.db.BeginTx(ctx, nil)',
  '\tif err != nil {',
  RETURN_ERR,
  '\t}',
  '\tdefer func() { _ = tx.Rollback() }() //nolint:errcheck // Commit decides.',
  '\tmade := Made{Name: name}',
  `\tif err := tx.QueryRowContext(ctx, ${makeCall}).Scan(&made.ID); err != nil {`,
  RETURN_ERR,
  '\t}',
  '\tif err := tx.QueryRowContext(ctx, `SELECT counts FROM removals WHERE id = $1`, made.ID).Scan(&made.Body); err != nil {',
  RETURN_ERR,
  '\t}',
  '\treturn made, tx.Commit()',
  '}',
].join('\n');

/** The missing-org-filter findings' lines in repo.go. */
async function findingLines(makeCall: string): Promise<number[]> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-key-from-tenant-call-'));
  try {
    await mkdir(join(dir, 'migrations'));
    await mkdir(join(dir, 'internal', 'store'), { recursive: true });
    await writeFile(join(dir, 'go.mod'), 'module example.com/app\n\ngo 1.22\n');
    await writeFile(join(dir, '.codeauditor.json'), JSON.stringify({ databaseType: 'postgresql' }));
    await writeFile(join(dir, 'migrations', '001_init.sql'), SCHEMA);
    await writeFile(join(dir, 'internal', 'store', 'types.go'), TYPES);
    await writeFile(join(dir, 'internal', 'store', 'repo.go'), REPO(makeCall));
    // Through the CLI, as a project is audited: the package-wide pass decides
    // which candidate of `q(…).Scan(…)` reaches the rule.
    const out = join(dir, '.out');
    await auditJson(dir, out, { CODE_AUDITOR_DATA_DIR: join(dir, '.ca-data'), NO_COLOR: '1' });
    const report = JSON.parse(await readFile(join(out, 'audit-report.json'), 'utf8')) as {
      analyzerResults?: Record<string, { violations?: Array<{ rule: string; file: string; line: number }> }>;
    };
    return Object.values(report.analyzerResults ?? {})
      .flatMap((a) => a.violations ?? [])
      .filter((v) => v.rule === 'missing-org-filter' && String(v.file).endsWith('repo.go'))
      .map((v) => v.line)
      .sort((a, b) => a - b);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('missing-org-filter: a key from a stored-function call given the tenant', () => {
  it('an id scanned from a call given the tenant is not reported', async () => {
    expect(await findingLines('`SELECT make_row($1, $2)`, tenant, name')).toEqual([]);
  });

  it('an id scanned from a call given no tenant value is still reported', async () => {
    expect(await findingLines('`SELECT make_row($1)`, name')).toEqual([16]);
  });
});
