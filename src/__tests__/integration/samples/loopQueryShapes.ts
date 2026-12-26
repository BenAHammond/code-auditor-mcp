/**
 * loop-query regression cases for loop shapes: one finding per loop however
 * many queries it issues, nested depth in the message, collection literals,
 * pagination, retry and page-draining loops, per-item read and write fixes, and
 * Go names bound per function, and which calls count as queries. Each was a unit
 * spec (spec68-loop-query-parity, loopQueryPagingAndAdvice, spec-19 r2-db-call-gate).
 */
import type { CaseSample, CaseSamples } from './types.js';

/** The pg driver: the dialect the `$1` placeholders are read in. */
const PG = { pg: '^8.11.0' };

/** The pg pool every TypeScript case queries through. */
const POOL = "import { Pool } from 'pg';\n\nconst db = new Pool();\n\n";

/** A TypeScript case in one pg project of its own: `body` follows the pool. */
const ts = (name: string, body: string[], extra: Partial<CaseSample> = {}): CaseSample => ({
  name, path: 'load.ts', code: POOL + body.join('\n') + '\n', ownProject: true, dependencies: PG, ...extra,
});

/** A Go file in package data importing context and database/sql, holding `fns`. */
const goFile = (...fns: string[][]): string =>
  ['package data', '', 'import (', '\t"context"', '\t"database/sql"', ')', '', ...fns.flatMap((f) => [...f, ''])].join('\n');

/** A Go body line returning the error, three tabs in. */
const RETURN_ERR = '\t\t\treturn err';

/** A Go function whose parameter `db` is a map: ranging over it queries nothing. */
const CLEAR_CACHE = ['func clearCache(db map[string]string) {', '\tfor k := range db {', '\t\tdelete(db, k)', '\t}', '}'];

/** A Go function deleting per table through its *sql.DB parameter `db`. */
const PURGE_TABLES = [
  'func purgeTables(ctx context.Context, db *sql.DB, tables []string, id string) {',
  '\tfor _, t := range tables {',
  '\t\tdb.ExecContext(ctx, "DELETE FROM "+t+" WHERE id = $1", id)',
  '\t}',
  '}',
];

/** A Go function whose `rows` is a *sql.Rows parameter: Next() is no query. */
const SCAN_NAMES = ['func scanNames(rows *sql.Rows) {', '\tfor rows.Next() {', '\t}', '}'];

/** A Go function whose local `rows` holds the *sql.DB and deletes per id. */
const DELETE_EACH = [
  'func deleteEach(ctx context.Context, db *sql.DB, ids []string) {',
  '\trows := db',
  '\tfor _, id := range ids {',
  '\t\trows.ExecContext(ctx, "DELETE FROM projects WHERE id = $1", id)',
  '\t}',
  '}',
];

/** A Go keyset page loop with `$n` placeholders. */
const GO_PAGE_LOOP = [
  'func allIDs(ctx context.Context, db *sql.DB) {',
  '\tvar lastID int64',
  '\tfor {',
  '\t\trows, _ := db.QueryContext(ctx, "SELECT id FROM projects WHERE id > $1 ORDER BY id LIMIT $2", lastID, 500)',
  '\t\tfor rows.Next() {',
  '\t\t\t_ = rows.Scan(&lastID)',
  '\t\t}',
  '\t}',
  '}',
];

/** A Go function over `db *sql.DB`, ids and cites, with `body` as its loop. */
const goRun = (...body: string[]): string =>
  goFile([
    'func Run(ctx context.Context, db *sql.DB, ids []int64, cites []string) error {',
    ...body,
    '\treturn nil',
    '}',
  ]);

/** A Go function returning a fixed list of kinds when `raw` is empty, and a
 *  list parsed from `raw` otherwise. */
const PARSE_KINDS = [
  'func parseKinds(raw, role string) []string {',
  '\tif strings.TrimSpace(raw) != "" {',
  '\t\treturn strings.Split(raw, ",")',
  '\t}',
  '\tswitch role {',
  '\tcase "a":',
  '\t\treturn []string{"alpha"}',
  '\tdefault:',
  '\t\treturn []string{"alpha", "beta"}',
  '\t}',
  '}',
];

/** A Go function looping over `parseKinds(arg, role)` and querying per kind. */
const perKind = (arg: string): string =>
  goFile([
    'func Search(ctx context.Context, db *sql.DB, raw, role string) error {',
    `\tkinds := parseKinds(${arg}, role)`,
    '\tfor _, kind := range kinds {',
    '\t\tif _, err := db.QueryContext(ctx, "SELECT id FROM items WHERE kind = $1", kind); err != nil {',
    RETURN_ERR,
    '\t\t}',
    '\t}',
    '\treturn nil',
    '}',
  ], PARSE_KINDS).replace('\t"database/sql"\n', '\t"database/sql"\n\t"strings"\n');

/** loop-query cases for loop shapes. */
export const LOOP_QUERY_SHAPE_CASES: CaseSamples = {
  'loop-query': {
    valid: [
      {
        name: 'Array.findIndex in a forEach is no query (find is only a substring of its name)',
        path: 'search.ts',
        code: `/** The index of the target id. */
export function searchIndex(items: Array<{ id: number; name: string }>, targetId: number): number {
  let found = -1;
  items.forEach(() => {
    const idx = items.findIndex((x) => x.id === targetId);
    if (idx !== -1) found = idx;
  });
  return found;
}
`,
        ownProject: true,
        dependencies: {},
      },
      {
        name: 'Go: a loop over a same-file function that returns only literal lists for its literal argument walks a fixed set',
        path: 'search.go',
        code: perKind('""'),
      },
      {
        name: 'Go: a loop that drains pages and returns on an empty one runs once per page',
        path: 'run.go',
        code: goRun(
          '\tvar after int64',
          '\tfor {',
          '\t\trows, err := db.QueryContext(ctx, "SELECT id FROM t WHERE id > $1 ORDER BY id", after)',
          '\t\tif err != nil {',
          RETURN_ERR,
          '\t\t}',
          '\t\tpage := collect(rows)',
          '\t\tif len(page) == 0 {',
          '\t\t\treturn nil',
          '\t\t}',
          '\t\tafter = page[len(page)-1]',
          '\t}',
        ),
      },
      ts('a loop that reads a whole tree level per pass and advances from all of it', [
        '/** Every descendant of an org, a level at a time. */',
        'export async function descendants(id: number) {',
        '  const out = [];',
        '  let level = [id];',
        '  while (level.length > 0) {',
        "    const children = (await db.query('SELECT * FROM orgs WHERE parent_id = ANY($1)', [level])).rows;",
        '    if (children.length === 0) break;',
        '    out.push(...children);',
        '    level = children.map((c) => c.id);',
        '  }',
        '  return out;',
        '}',
      ]),
      ts('for…of and .forEach over an array literal run a fixed number of times', [
        '/** Checks the two fixed roles and keys. */',
        'export async function roles() {',
        "  for (const role of ['owner', 'runtime']) {",
        "    await db.query('SELECT 1 FROM roles WHERE name = $1', [role]);",
        '  }',
        "  ['a', 'b'].forEach((k) => db.query('SELECT 1 FROM keys WHERE k = $1', [k]));",
        '}',
      ]),
      ts('a counted for whose start and bound are number literals runs a fixed number of times', [
        '/** Seeds three rows. */',
        'export async function seed() {',
        '  for (let i = 0; i < 3; i++) {',
        "    await db.query('INSERT INTO seeds (n) VALUES ($1)', [i]);",
        '  }',
        '}',
      ]),
      ts('KILL takes one session id, so one statement per session is the only way', [
        '/** Ends every listed session. */',
        'export async function killAll(rows: Array<{ id: number }>) {',
        '  await Promise.all(rows.map((row) => db.query(`KILL ${row.id}`)));',
        '}',
      ]),
      {
        name: 'a Go counted for whose start and bound are integer literals runs a fixed number of times',
        path: 'seed.go',
        code: goRun('\tfor i := 0; i < 3; i++ {', '\t\tdb.ExecContext(ctx, "INSERT INTO seeds (n) VALUES ($1)", i)', '\t}'),
        ownProject: true,
        dependencies: {},
      },
      ts('keyset pagination: each pass fetches the page after the last id of the one before', [
        '/** Reads every project id a page at a time. */',
        'export async function allIds() {',
        '  const ids = [];',
        '  let lastId = 0;',
        '  while (true) {',
        "    const page = await db.query('SELECT id FROM projects WHERE id > $1 ORDER BY id LIMIT $2', [lastId, 500]);",
        '    ids.push(...page.rows);',
        '    if (page.rows.length < 500) return ids;',
        '    lastId = page.rows[page.rows.length - 1].id;',
        '  }',
        '}',
      ]),
      ts('bounded retry: the body returns on success and repeats only through continue', [
        '/** Runs one statement, retrying twice. */',
        'export async function withRetry(sql: string) {',
        '  for (let attempt = 0; ; attempt++) {',
        '    try {',
        '      return await db.query(sql);',
        '    } catch (e) {',
        '      if (attempt < 2) continue;',
        '    }',
        "    throw new Error('gave up');",
        '  }',
        '}',
      ]),
      ts('a loop with no query in it', [
        '/** Adds the ids. */',
        'export function sum(ids: number[]) {',
        '  let total = 0;',
        '  for (const id of ids) {',
        '    total += id;',
        '  }',
        '  return total;',
        '}',
      ]),
      {
        name: 'Go, no dialect: a keyset page query with numbered placeholders is not per item',
        path: 'page.go',
        code: goFile(GO_PAGE_LOOP),
        ownProject: true,
        dependencies: {},
      },
    ],
    invalid: [
      {
        name: 'Go: the same function given a value read from the request returns a list parsed from it: per item',
        path: 'search.go',
        code: perKind('raw'),
        count: 1,
      },
      {
        name: 'a collection find per item on a database handle, no dialect',
        path: 'find.ts',
        code: `import Database from 'better-sqlite3';

const db = new Database(':memory:');

/** Loads each user. */
export async function findInLoop(ids: number[]) {
  const results = [];
  for (const id of ids) {
    results.push(await db.users.find({ id }));
  }
  return results;
}
`,
        ownProject: true,
        dependencies: {},
        count: 1,
      },
      {
        name: 'a select chain per item on a database handle, no dialect',
        path: 'select.ts',
        code: `import Database from 'better-sqlite3';

const db = new Database(':memory:');

/** Loads each user. */
export async function selectInLoop(ids: number[]) {
  const results = [];
  for (const id of ids) {
    results.push(await db.select().from('users').where('id = ?', id));
  }
  return results;
}
`,
        ownProject: true,
        dependencies: {},
        count: 1,
      },
      {
        name: 'Go: a read per id gets the read-in-one-query fix',
        path: 'run.go',
        code: goRun(
          '\tfor _, id := range ids {',
          '\t\tvar name string',
          '\t\t_ = db.QueryRowContext(ctx, "SELECT name FROM t WHERE id = $1", id).Scan(&name)',
          '\t}',
        ),
        count: 1,
        mentions: ['Read every row the loop needs in one query before it (`WHERE id = ANY($1)` / `IN (…)`, or a join)'],
      },
      {
        name: 'Go: an INSERT per item gets the multi-row INSERT fix',
        path: 'run.go',
        code: goRun(
          '\tfor _, c := range cites {',
          '\t\tif _, err := db.ExecContext(ctx, "INSERT INTO cites (id) VALUES ($1)", c); err != nil {',
          RETURN_ERR,
          '\t\t}',
          '\t}',
        ),
        count: 1,
        mentions: ['a multi-row INSERT'],
      },
      ts('a loop that follows the first row to its parent, one row per pass', [
        '/** The org path from the root down to an org. */',
        'export async function ancestors(id: number) {',
        '  const path = [];',
        '  let current = id;',
        '  while (current) {',
        "    const rows = (await db.query('SELECT * FROM orgs WHERE id = $1 LIMIT 1', [current])).rows;",
        '    if (rows.length === 0) break;',
        '    path.unshift(rows[0]);',
        '    current = rows[0].parentId;',
        '  }',
        '  return path;',
        '}',
      ], { count: 1 }),
      ts('a loop issuing two queries is one finding', [
        '/** Loads each user and their orders. */',
        'export async function load(ids: number[]) {',
        '  for (const id of ids) {',
        "    await db.query('SELECT * FROM users WHERE id = $1', [id]);",
        "    await db.query('SELECT * FROM orders WHERE user_id = $1', [id]);",
        '  }',
        '}',
      ], { count: 1, mentions: ['loop at line 7'] }),
      ts('a nested loop names its depth', [
        '/** Loads each user of each group. */',
        'export async function load(groups: { ids: number[] }[]) {',
        '  for (const g of groups) {',
        '    for (const id of g.ids) {',
        "      await db.query('SELECT * FROM users WHERE id = $1', [id]);",
        '    }',
        '  }',
        '}',
      ], { count: 1, mentions: ['(nested 2 levels deep)'] }),
      ts('a counted for bounded by a collection length is per item', [
        '/** Inserts each id. */',
        'export async function insertAll(ids: number[]) {',
        '  for (let i = 0; i < ids.length; i++) {',
        "    await db.query('INSERT INTO seen (id) VALUES ($1)', [ids[i]]);",
        '  }',
        '}',
      ], { count: 1 }),
      {
        name: 'a Go counted for bounded by a length is per item',
        path: 'each.go',
        code: goRun('\tfor i := 0; i < len(ids); i++ {', '\t\tdb.ExecContext(ctx, "INSERT INTO seen (id) VALUES ($1)", ids[i])', '\t}'),
        ownProject: true,
        dependencies: {},
        count: 1,
      },
      ts('a data-driven loop around a literal one is still per item', [
        '/** Checks the fixed roles in each org. */',
        'export async function roles(orgs: string[]) {',
        '  for (const org of orgs) {',
        "    for (const role of ['owner', 'runtime']) {",
        "      await db.query('SELECT 1 FROM roles WHERE org = $1 AND name = $2', [org, role]);",
        '    }',
        '  }',
        '}',
      ], { count: 1 }),
      ts('a per-row statement inside a page loop', [
        '/** Marks every project touched, a page at a time. */',
        'export async function touchAll() {',
        '  let offset = 0;',
        '  while (true) {',
        "    const page = await db.query('SELECT id FROM projects ORDER BY id LIMIT 100 OFFSET $1', [offset]);",
        '    for (const row of page.rows) {',
        "      await db.query('UPDATE projects SET touched = 1 WHERE id = $1', [row.id]);",
        '    }',
        '    if (page.rows.length < 100) return;',
        '    offset += page.rows.length;',
        '  }',
        '}',
      ], { count: 1, mentions: ['loop at line 10'] }),
      ts('a single-row lookup in a condition loop', [
        '/** Looks up each name. */',
        'export async function byName(names: string[]) {',
        '  let i = 0;',
        '  while (i < names.length) {',
        "    await db.query('SELECT id FROM projects WHERE name = $1 LIMIT 1', [names[i]]);",
        '    i++;',
        '  }',
        '}',
      ], { count: 1 }),
      {
        name: 'Go: another function binding db to a map, before, does not hide the database',
        path: 'scope.go',
        code: goFile(CLEAR_CACHE, PURGE_TABLES),
        count: 1,
        mentions: ['loop at line 15'],
      },
      {
        name: 'Go: another function binding db to a map, after, does not hide the database',
        path: 'scope.go',
        code: goFile(PURGE_TABLES, CLEAR_CACHE),
        count: 1,
      },
      {
        name: 'Go: a *sql.Rows parameter in one function, a local rows holding the database in the next',
        path: 'scope.go',
        code: goFile(SCAN_NAMES, DELETE_EACH),
        count: 1,
      },
      {
        name: 'Go: a local rows holding the database, then a *sql.Rows parameter in the next function',
        path: 'scope.go',
        code: goFile(DELETE_EACH, SCAN_NAMES),
        count: 1,
      },
    ],
  },
};
