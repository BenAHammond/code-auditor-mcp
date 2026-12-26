/**
 * loop-query cases for a call that asks the same thing on every pass: none of
 * its arguments, nor its receiver or chained arguments, is a value the loop
 * declares or changes. The finding tells the agent to hoist it, not batch it.
 * A call that does take something the loop changes keeps the batching advice.
 */
import type { CaseSample, CaseSamples } from './types.js';

/** The pg driver, so `$1` placeholders read as Postgres. */
const PG = { pg: '^8.11.0' };

/** A TypeScript case in a project of its own. */
const ts = (name: string, code: string, more: Partial<CaseSample> = {}): CaseSample =>
  ({ name, path: 'sync.ts', code, ownProject: true, dependencies: PG, ...more });

/** A loop over `items` whose body runs `call`, then uses `row`. */
const tsLoop = (call: string): string => `import { Pool } from 'pg';
const pool = new Pool();
export async function sync(orgId: string, items: { id: string }[]) {
  for (const item of items) {
    const row = await ${call};
    console.log(item.id, row.rows.length);
  }
}
`;

/** The hoist advice, for a loop starting on `line`. */
const HOIST = (line: number): string[] => [
  'None of its arguments changes in the loop, so it fetches the same thing on every pass.',
  `Call it once before the loop (line ${line}), keep the result in a variable, and use that inside the loop.`,
];

/** The batching advice for a read. */
const BATCH = 'Read every row the loop needs in one query before it';

/** A Go module whose loop calls a store method that reads the database. */
const GO_MOD = 'module example.com/docs\n\ngo 1.22\n';
const goStore = (loopBody: string): string => `// Package docs is a fixture.
package docs

import (
\t"context"
\t"database/sql"
)

// Templates reads stored templates.
type Templates struct{ db *sql.DB }

// Template reads one document's template.
func (o *Templates) Template(ctx context.Context, tenant, docID string) (string, error) {
\tvar body string
\terr := o.db.QueryRowContext(ctx, "SELECT body FROM templates WHERE tenant = $1 AND doc_id = $2", tenant, docID).Scan(&body)
\treturn body, err
}

// Svc checks files.
type Svc struct{ Templates *Templates }

// Check compares each file with the template.
func (s *Svc) Check(ctx context.Context, tenant, docID string, names []string) error {
\tfor _, name := range names {
${loopBody}
\t}
\treturn nil
}
`;

/** loop-query cases for loop-invariant calls; merged into the harness's case table. */
export const LOOP_QUERY_INVARIANT_CASES: CaseSamples = {
  'loop-query': {
    invalid: [
      ts('a query whose arguments the loop never changes is hoisted, not batched',
        tsLoop("pool.query('SELECT * FROM settings WHERE org_id = $1', [orgId])"),
        { count: 1, mentions: [...HOIST(4), 'If it must run every pass'] }),
      ts('a query taking the loop variable keeps the batching advice',
        tsLoop("pool.query('SELECT * FROM rows WHERE id = $1', [item.id])"),
        { count: 1, mentions: ['It runs once per item, an N+1 round trip.', BATCH] }),
      ts('a value made by a call in the arguments can differ each pass',
        tsLoop("pool.query('SELECT * FROM rows WHERE at < $1', [Date.now()])"),
        { count: 1, mentions: [BATCH] }),
      ts('a name declared in the loop body changes every pass',
        `import { Pool } from 'pg';
const pool = new Pool();
export async function sync(items: { id: string }[]) {
  for (const item of items) {
    const { id } = item;
    const row = await pool.query('SELECT * FROM rows WHERE id = $1', [id]);
    console.log(row.rows.length);
  }
}
`, { count: 1, mentions: [BATCH] }),
      {
        name: 'Go: a method call in a range loop whose arguments are all from outside it names the query and says to hoist it',
        path: 'docs.go', code: goStore('\t\ttemplate, err := s.Templates.Template(ctx, tenant, docID)\n\t\tif err != nil || template == name {\n\t\t\treturn err\n\t\t}'),
        ownProject: true, files: { 'go.mod': GO_MOD },
        count: 1, mentions: ['Template, query at', ...HOIST(24)],
      },
      {
        name: 'Go: the same call taking the range variable says to batch',
        path: 'docs.go', code: goStore('\t\ttemplate, err := s.Templates.Template(ctx, tenant, name)\n\t\tif err != nil || template == "" {\n\t\t\treturn err\n\t\t}'),
        ownProject: true, files: { 'go.mod': GO_MOD },
        count: 1, mentions: ['It runs once per item, an N+1 round trip.', BATCH],
      },
    ],
  },
};
