/**
 * dynamic-sql-construction (Go): a parameter of an unexported function whose
 * callers pass elements of a slice that an earlier loop checked, element by
 * element, against an identifier regex is not a caller value. Real source
 * through the phase model; each `it` is a card criterion or its control.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { runPhaseModelOverFiles } from '../phase/phaseModel.js';

const ROOT = '/repo';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const HEADER = [
  'package store',
  '',
  'import (',
  '\t"database/sql"',
  '\t"errors"',
  '\t"net/http"',
  '\t"regexp"',
  '',
  '\t_ "github.com/lib/pq"',
  ')',
  '',
  'var ident = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_$]*$`)',
  '',
  'func describe(db *sql.DB, t string) (*sql.Rows, error) {',
  '\treturn db.Query("DESCRIBE TABLE " + t)',
  '}',
  '',
];

async function findings(body: string[]) {
  const content = [...HEADER, ...body, ''].join('\n');
  const { findings } = await runPhaseModelOverFiles(
    [{ path: `${ROOT}/store/store.go`, content }],
    new Map(),
    { projectRoot: ROOT, enabledRules: new Set(['dynamic-sql-construction']), sqlDialect: 'postgresql' },
  );
  return findings;
}

/** `Run`'s signature: `withRequest` adds an `r *http.Request` parameter. */
const run = (withRequest: boolean, ...body: string[][]): string[] => [
  '// Run describes each named table.',
  `func Run(db *sql.DB, names []string${withRequest ? ', r *http.Request' : ''}) error {`,
  ...body.flat(),
  '\treturn nil',
  '}',
];
/** A loop over `names` whose `if !ident.MatchString(t)` block ends in `exit`. */
const checkLoop = (exit = 'return errors.New("bad name")', inner: string[] = []): string[] => [
  '\tfor _, t := range names {',
  '\t\tif !ident.MatchString(t) {',
  `\t\t\t${exit}`,
  '\t\t}',
  ...inner,
  '\t}',
];
const CALL = '\t\tdescribe(db, t)';
const USE_LOOP = ['\tfor _, t := range names {', CALL, '\t}'];
const FROM_REQUEST = 'r.URL.Query().Get("t")';

describe('Go dynamic-sql-construction: a slice validated by an earlier loop', () => {
  it('control: a guard in the calling loop already covers the argument', async () => {
    expect(await findings(run(false, checkLoop(undefined, [CALL])))).toHaveLength(0);
  });

  it('caller regex guard covers an unexported parameter', async () => {
    expect(await findings(run(false, checkLoop(), USE_LOOP))).toHaveLength(0);
  });

  it('an unguarded call site still reports', async () => {
    const out = await findings(run(true, checkLoop(), USE_LOOP, [`\tdescribe(db, ${FROM_REQUEST})`]));
    expect(out).toHaveLength(1);
    expect(out[0].line).toBe(15);
  });

  it('a slice changed after the check is not covered', async () => {
    expect(await findings(run(true, checkLoop(), [`\tnames = append(names, ${FROM_REQUEST})`], USE_LOOP))).toHaveLength(1);
  });

  it('a checking loop that only continues leaves the bad element in', async () => {
    expect(await findings(run(false, checkLoop('continue'), USE_LOOP))).toHaveLength(1);
  });

  it('an element written after the check is not covered', async () => {
    expect(await findings(run(true, checkLoop(), [`\tnames[0] = ${FROM_REQUEST}`], USE_LOOP))).toHaveLength(1);
  });
});
