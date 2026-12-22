/**
 * dynamic-sql-construction: an identifier the code validates by a check the
 * audit cannot follow (an identifier regex, a character allowlist) is as safe
 * as a fixed one, so the fix must say it may be kept and dismissed. Real source
 * through the phase model; the `it` name is the card's criterion.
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

describe('dynamic-sql-construction fix', () => {
  it('dismiss clause names a validated value', async () => {
    const content = [
      'package store',
      '',
      'import (',
      '\t"database/sql"',
      '',
      '\t_ "github.com/lib/pq"',
      ')',
      '',
      '// Describe lists the columns of table t.',
      'func Describe(db *sql.DB, t string) (*sql.Rows, error) {',
      '\treturn db.Query("DESCRIBE TABLE " + t)',
      '}',
      '',
    ].join('\n');
    const { findings } = await runPhaseModelOverFiles(
      [{ path: `${ROOT}/store/store.go`, content }],
      new Map(),
      { projectRoot: ROOT, enabledRules: new Set(['dynamic-sql-construction']), sqlDialect: 'postgresql' },
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].suggestion).toContain('checked against a pattern that admits no quote, whitespace or comment marker (an identifier regex, a character allowlist)');
    expect(findings[0].suggestion).toContain('code-audit dismiss <fingerprint> --reason');
  });
});
