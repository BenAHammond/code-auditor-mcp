/**
 * dynamic-sql-construction (Go): a value reassigned from a same-package
 * sanitizer whose returned string is rebuilt only from bytes indexed out of a
 * constant alphabet is not a caller value. A sanitizer that copies the input
 * byte proves nothing and still reports. Real source through the phase model;
 * each `it` is a card criterion or its control.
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

const IMPORTS = [
  'package store',
  '',
  'import (',
  '\t"context"',
  '\t"database/sql"',
  '\t"errors"',
  '\t"fmt"',
  '\t"regexp"',
  '\t"strings"',
  '',
  '\t_ "github.com/lib/pq"',
  ')',
  '',
];

/** Leave the function when the sanitizer refused the value. */
/** A function's last line, handing back the query's error. */
const RETURN_ERR = '\treturn err';
const ON_ERROR_RETURN = ['\tif err != nil {', `\t${RETURN_ERR}`, '\t}'];
/** The byte a constant-alphabet sanitizer writes: the alphabet's own. */
const ALPHABET_BYTE = 'alphabet[index]';

/** Letters, digits and underscore: no character two writes could join into SQL syntax. */
const PLAIN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_';

/** The sanitizer; `written` is the byte expression it writes per input byte. */
function cleaner(written: string, alphabet = PLAIN_ALPHABET): string[] {
  return [
    'func clean(k string) (string, error) {',
    `\tconst alphabet = "${alphabet}"`,
    '\tvar safe strings.Builder',
    '\tfor i, part := range strings.Split(k, "/") {',
    '\t\tif part == "" {',
    '\t\t\treturn "", errors.New("bad key")',
    '\t\t}',
    '\t\tif i > 0 {',
    "\t\t\tsafe.WriteByte('/')",
    '\t\t}',
    '\t\tfor j := 0; j < len(part); j++ {',
    '\t\t\tindex := strings.IndexByte(alphabet, part[j])',
    '\t\t\tif index < 0 {',
    '\t\t\t\treturn "", errors.New("bad key")',
    '\t\t\t}',
    `\t\t\tsafe.WriteByte(${written})`,
    '\t\t}',
    '\t}',
    '\treturn safe.String(), nil',
    '}',
    '',
  ];
}

const REMOVE = [
  '// Remove deletes a staged object.',
  'func Remove(db *sql.DB, k string) error {',
  '\tk, err := clean(k)',
  ...ON_ERROR_RETURN,
  '\t_, err = db.Query(fmt.Sprintf("REMOVE @stage/%s", k))',
  RETURN_ERR,
  '}',
];

/** The evaluation repo's shape: a regex-guarded field and a sanitized key. */
const STORE = [
  'var stageIdent = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_$]*$`)',
  '',
  'type Store struct {',
  '\tdb    *sql.DB',
  '\tstage string',
  '}',
  '',
  '// NewStore checks the stage name once.',
  'func NewStore(db *sql.DB, stage string) (*Store, error) {',
  '\tif db == nil || !stageIdent.MatchString(stage) {',
  '\t\treturn nil, errors.New("bad stage")',
  '\t}',
  '\treturn &Store{db: db, stage: stage}, nil',
  '}',
  '',
  'func (s *Store) check(k string) (string, error) {',
  '\treturn clean(k)',
  '}',
  '',
  '// Remove deletes a staged object.',
  'func (s *Store) Remove(k string) error {',
  '\tk, err := s.check(k)',
  ...ON_ERROR_RETURN,
  '\t_, err = s.db.Query(fmt.Sprintf("REMOVE @%s/%s", s.stage, k))',
  RETURN_ERR,
  '}',
];

async function findings(body: string[]) {
  const content = [...IMPORTS, ...body, ''].join('\n');
  const { findings } = await runPhaseModelOverFiles(
    [{ path: `${ROOT}/store/store.go`, content }],
    new Map(),
    { projectRoot: ROOT, enabledRules: new Set(['dynamic-sql-construction']), sqlDialect: 'postgresql' },
  );
  return findings;
}

describe('dynamic-sql-construction: Go sanitizer return value', () => {





  it('alphabet-rebuilt return is safe', async () => {
    expect(await findings([...cleaner(ALPHABET_BYTE), ...REMOVE])).toHaveLength(0);
  });

  it('a copying sanitizer still reports', async () => {
    const found = await findings([...cleaner('part[j]'), ...REMOVE]);
    expect(found).toHaveLength(1);
    expect(found[0].line).toBe(IMPORTS.length + cleaner('x').length + 7);
  });

  it('a hyphen in the alphabet still reports', async () => {
    expect(await findings([...cleaner(ALPHABET_BYTE, `${PLAIN_ALPHABET}-.`), ...REMOVE])).toHaveLength(1);
  });

  it('a helper that returns its input is not a sanitizer', async () => {
    const body = REMOVE.map((l) => l.replace('clean(k)', 'same(k)'));
    expect(await findings(['func same(k string) (string, error) {', '\treturn k, nil', '}', '', ...body])).toHaveLength(1);
  });

  it('an element store after a zero-value declaration is a write', async () => {
    const body = [
      '// DeleteNamed splices quoted names.',
      'func DeleteNamed(db *sql.DB, names []string) error {',
      '\tquoted := make([]string, len(names))',
      '\tfor i, n := range names {',
      "\t\tquoted[i] = \"'\" + n + \"'\"",
      '\t}',
      '\t_, err := db.Query("DELETE FROM sessions WHERE name IN (" + strings.Join(quoted, ",") + ")")',
      RETURN_ERR,
      '}',
    ];
    expect(await findings(body)).toHaveLength(1);
  });

  it('a write after the use inside a loop reaches it', async () => {
    const body = [
      '// RemoveAll deletes staged objects.',
      'func RemoveAll(db *sql.DB, k string, more []string) error {',
      '\tk, err := clean(k)',
      ...ON_ERROR_RETURN,
      '\tfor _, m := range more {',
      '\t\tdb.Query(fmt.Sprintf("REMOVE @stage/%s", k))',
      '\t\tk = m',
      '\t}',
      '\treturn nil',
      '}',
    ];
    expect(await findings([...cleaner(ALPHABET_BYTE), ...body])).toHaveLength(1);
  });

  it('a builder written through a pointer is not judged by its own writes', async () => {
    const leaky = cleaner(ALPHABET_BYTE).map((l) => l.replace('\treturn safe.String(), nil', '\tfmt.Fprintf(&safe, "%s", k)\n\treturn safe.String(), nil'));
    expect(await findings([...leaky, ...REMOVE])).toHaveLength(1);
  });

  it('a byte variable holding an input byte is not safe as written text', async () => {
    const byByte = cleaner('b').map((l) => l.replace('\t\t\tsafe.WriteByte(b)', '\t\t\tvar b byte = part[j]\n\t\t\tsafe.WriteByte(b)'));
    expect(await findings([...byByte, ...REMOVE])).toHaveLength(1);
  });

  it('a sanitizer reached through a method and a guarded field are both settled', async () => {
    expect(await findings([...cleaner(ALPHABET_BYTE), ...STORE])).toHaveLength(0);
  });

  it('the message names only the value left unproven, not the guarded field', async () => {
    const found = await findings([...cleaner('part[j]'), ...STORE]);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('built from `k`,');
    expect(found[0].message).not.toContain('s.stage');
  });

  it('an unguarded field is still named', async () => {
    const unguarded = STORE.map((l) => l.replace('db == nil || !stageIdent.MatchString(stage)', 'db == nil'));
    const found = await findings([...cleaner('part[j]'), ...unguarded]);
    expect(found).toHaveLength(1);
    expect(found[0].message).toContain('built from `s.stage` and `k`,');
  });
});
