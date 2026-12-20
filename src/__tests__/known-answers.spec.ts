/**
 * The verify:known-answers judge: a known answer is a hit when its rule reports
 * the pinned line before the fix and not the fixed statement after. Pure: the
 * findings and file lines are given directly.
 */
import { describe, expect, it } from 'vitest';
import { judgeAnswer, pinProblems } from '../../scripts/known-answers.mjs';

const answer = {
  id: 'demo-sql',
  repo: 'example/demo',
  preSha: 'aaaa',
  fixSha: 'bbbb',
  file: 'store/db.go',
  line: 3,
  rule: 'sql-injection-risk',
  statement: "WHERE name = '%s'",
};

const HEADER = 'package store';
const preLines = [HEADER, '', `q := fmt.Sprintf("SELECT * FROM t WHERE name = '%s'", n)`, 'db.Query(q)'];
const fixLines = [HEADER, '', 'q := "SELECT * FROM t WHERE name = ?"', 'db.Query(q, n)'];
const finding = (line: number, rule = 'sql-injection-risk', message = 'Potential SQL injection risk') =>
  ({ rule, file: '/tmp/x/pre/store/db.go', line, message });

describe('judgeAnswer', () => {
  it('is a hit when the pinned line is reported before the fix and nothing after', () => {
    expect(judgeAnswer(answer, { findings: [finding(3)], lines: preLines }, { findings: [], lines: fixLines }))
      .toEqual({ id: 'demo-sql', hit: true, problems: [] });
  });

  it('fails, naming the answer, rule and line, when the pre-fix finding is lost', () => {
    const v = judgeAnswer(answer, { findings: [finding(4)], lines: preLines }, { findings: [], lines: fixLines });
    expect(v.hit).toBe(false);
    expect(v.problems).toEqual([`demo-sql: sql-injection-risk no longer reports store/db.go:3 before the fix (\`WHERE name = '%s'\`): recall lost`]);
  });

  it('fails when the fix still reports the statement the fix changed, wherever it moved', () => {
    const stillThere = [HEADER, '// moved', '', `q := fmt.Sprintf("SELECT * FROM t WHERE name = '%s'", n)`];
    const v = judgeAnswer(answer, { findings: [finding(3)], lines: preLines }, { findings: [finding(4)], lines: stillThere });
    expect(v.problems).toEqual([`demo-sql: sql-injection-risk reports store/db.go:4 at the fix, on the statement the fix changed (\`WHERE name = '%s'\`)`]);
  });

  it('ignores fix-side findings of the rule on other statements', () => {
    const v = judgeAnswer(answer, { findings: [finding(3)], lines: preLines }, { findings: [finding(4)], lines: fixLines });
    expect(v.hit).toBe(true);
  });

  it('fails when the vendored file no longer holds the statement at the pinned line', () => {
    const v = judgeAnswer(answer, { findings: [finding(3)], lines: fixLines }, { findings: [], lines: fixLines });
    expect(v.problems[0]).toContain('the vendored file and the pin disagree');
  });

  it('counts only findings whose message names the defect when the pin sets one', () => {
    const pinned = { ...answer, message: 'writes map' };
    const other = finding(3, 'sql-injection-risk', 'Potential SQL injection risk');
    expect(judgeAnswer(pinned, { findings: [other], lines: preLines }, { findings: [], lines: fixLines }).hit).toBe(false);
    const named = finding(3, 'sql-injection-risk', 'goroutine writes map s.timers');
    expect(judgeAnswer(pinned, { findings: [named], lines: preLines }, { findings: [], lines: fixLines }).hit).toBe(true);
  });

  it('does not count another rule on the pinned line', () => {
    const v = judgeAnswer(answer, { findings: [finding(3, 'loop-query')], lines: preLines }, { findings: [], lines: fixLines });
    expect(v.hit).toBe(false);
  });
});

describe('pinProblems', () => {
  it('accepts well-formed pins', () => {
    expect(pinProblems([answer, { ...answer, id: 'other' }])).toEqual([]);
  });

  it('names missing fields, empty messages and repeated ids', () => {
    const { statement: _dropped, ...noStatement } = answer;
    expect(pinProblems([{ ...noStatement, id: 'first' }, { ...answer, message: '' }, answer])).toEqual([
      'known answers[0]: `statement` must be a non-empty string',
      'known answers[1]: `message` must be a non-empty string when set',
      'known answers[2]: duplicate id demo-sql',
    ]);
  });

  it('rejects an empty list', () => {
    expect(pinProblems([])).toEqual(['known answers: `answers` must be a non-empty array']);
  });
});
