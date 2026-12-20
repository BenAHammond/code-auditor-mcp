/**
 * known-answers.mjs — the pure half of the `verify:known-answers` gate.
 *
 * A known answer is a real defect from a project's history, fixed by a known
 * commit: the file before the fix must be reported by the rule at the pinned
 * line, and the file at the fix must not be reported on the statement the fix
 * changed. Line numbers move between commits, so the fix side is judged by the
 * statement's text, not its line.
 *
 * Everything here is a function of its arguments: the gate script does the
 * audits and file reads, and the unit test feeds findings directly.
 */

/**
 * @typedef {{ id: string, repo: string, preSha: string, fixSha: string,
 *   file: string, line: number, rule: string, statement: string,
 *   message?: string, fixRemovesFile?: boolean }} KnownAnswer
 *   `message`, when set, is a substring of the finding's message that names
 *   this defect, for a line the rule reports for more than one reason.
 * @typedef {{ rule: string, file: string, line: number, message: string }} Finding
 * @typedef {{ id: string, hit: boolean, problems: string[] }} Verdict
 */

/** Fields every pin must carry, and their types. */
const FIELDS = { id: 'string', repo: 'string', preSha: 'string', fixSha: 'string', file: 'string', line: 'number', rule: 'string', statement: 'string' };

/**
 * Problems with the pins file's shape: a missing or mistyped field, or a
 * repeated id. Empty when every pin is well-formed.
 *
 * @param {unknown} pins The parsed `specs/known-answers.json` `answers` array.
 * @returns {string[]} One message per problem.
 */
export function pinProblems(pins) {
  if (!Array.isArray(pins) || pins.length === 0) return ['known answers: `answers` must be a non-empty array'];
  const problems = [];
  const seen = new Set();
  for (const [i, pin] of pins.entries()) {
    for (const [field, type] of Object.entries(FIELDS)) {
      if (typeof pin?.[field] !== type || pin[field] === '') problems.push(`known answers[${i}]: \`${field}\` must be a non-empty ${type}`);
    }
    if (pin?.message !== undefined && (typeof pin.message !== 'string' || pin.message === '')) problems.push(`known answers[${i}]: \`message\` must be a non-empty string when set`);
    if (seen.has(pin?.id)) problems.push(`known answers[${i}]: duplicate id ${pin.id}`);
    seen.add(pin?.id);
  }
  return problems;
}

/** Does a finding's path name the answer's file (findings carry absolute paths)? */
function inFile(finding, file) {
  return finding.file === file || finding.file.endsWith(`/${file}`);
}

/** Is this finding the answer's defect: its rule, in its file, with its message? */
function ofAnswer(finding, answer) {
  return finding.rule === answer.rule && inFile(finding, answer.file)
    && (answer.message === undefined || finding.message.includes(answer.message));
}

/**
 * Judge one answer: hit when the pre-fix audit reports the rule at the pinned
 * line (whose text holds the statement) and the fix audit reports the rule on
 * no line holding the statement.
 *
 * @param {KnownAnswer} answer The pin.
 * @param {{ findings: Finding[], lines: string[] }} pre The pre-fix audit's findings and the file's lines.
 * @param {{ findings: Finding[], lines: string[] }} fix The fix audit's findings and the file's lines.
 * @returns {Verdict} The verdict, with a message per failed check naming the answer, rule and line.
 */
export function judgeAnswer(answer, pre, fix) {
  const { id, rule, file, line, statement } = answer;
  const problems = [];
  const pinned = pre.lines[line - 1] ?? '';
  if (!pinned.includes(statement)) {
    problems.push(`${id}: ${file}:${line} before the fix no longer holds \`${statement}\` (the vendored file and the pin disagree)`);
  } else if (!pre.findings.some((f) => ofAnswer(f, answer) && f.line === line)) {
    problems.push(`${id}: ${rule} no longer reports ${file}:${line} before the fix (\`${statement}\`): recall lost`);
  }
  const after = fix.findings.filter((f) => ofAnswer(f, answer) && (fix.lines[f.line - 1] ?? '').includes(statement));
  for (const f of after) {
    problems.push(`${id}: ${rule} reports ${file}:${f.line} at the fix, on the statement the fix changed (\`${statement}\`)`);
  }
  return { id, hit: problems.length === 0, problems };
}
