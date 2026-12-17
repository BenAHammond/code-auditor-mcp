/**
 * The table-lifecycle rules (`written-never-read`, `read-never-written`) judge
 * a table one-sided from the statements that parsed. A statement the parser
 * rejected contributes no read or write, so a table it touches can look
 * one-sided when it is not. Such a table's verdict is withheld: no finding, and
 * a `cannot-fire` diagnostic naming the unparsed statement as the cause, which
 * the rule's coverage reads as a site it could not judge.
 *
 * Which tables an unparsed statement touches is read from its text: any word
 * equal to the table's name. That over-approximates, which is the safe side
 * here — it can only withhold a verdict, never produce one.
 */
import type { Finding } from './types.js';
import type { UnparseableSql } from '../analyzers/universal/schema/codeAnalysis.js';
import type { CoverageDiagnostic } from '../types.js';

/** The rules whose verdict is an absence across every statement in the corpus. */
export const LIFECYCLE_RULES: ReadonlySet<string> = new Set([
  'cross-domain/written-never-read',
  'cross-domain/read-never-written',
]);

/** The coverage cause an unparsed statement records against a lifecycle rule. */
export const UNPARSED_STATEMENT_CAUSE = 'unparsed-statement';

/** The words of a SQL text, lowercased (identifier characters only). */
function wordsOf(sql: string): Set<string> {
  return new Set(sql.toLowerCase().match(/[a-z_][a-z0-9_$]*/g) ?? []);
}

/** The table a lifecycle finding judged (the rule records it in `details`). */
function tableOf(finding: Finding): string | null {
  const table = typeof finding.details === 'object' ? finding.details?.table : undefined;
  return typeof table === 'string' ? table : null;
}

/**
 * Withhold every lifecycle finding whose table an unparsed statement may touch.
 *
 * @param findings - The phase model's findings.
 * @param unparseable - The corpus's unparsed SQL statements, with their files.
 * @returns The findings kept, and one diagnostic per withheld finding.
 */
export function withholdLifecycleOverUnparsed(
  findings: readonly Finding[],
  unparseable: readonly (UnparseableSql & { file: string })[],
): { findings: Finding[]; diagnostics: CoverageDiagnostic[] } {
  if (unparseable.length === 0) return { findings: [...findings], diagnostics: [] };
  const statements = unparseable.map((u) => ({ u, words: wordsOf(u.sqlText) }));
  const kept: Finding[] = [];
  const diagnostics: CoverageDiagnostic[] = [];
  for (const f of findings) {
    const table = LIFECYCLE_RULES.has(f.ruleId) ? tableOf(f) : null;
    const unparsed = table ? statements.find((s) => s.words.has(table.toLowerCase())) : undefined;
    if (!unparsed) {
      kept.push(f);
      continue;
    }
    const { u } = unparsed;
    diagnostics.push({
      analyzerName: 'schema',
      kind: 'cannot-fire',
      message: `Table '${table}' was not judged by ${f.ruleId}: a SQL statement naming it could not be parsed ('${u.reason}'), so whether it is also ${f.ruleId.endsWith('read-never-written') ? 'written' : 'read'} is unknown.`,
      file: u.file,
      line: u.location.line,
      details: {
        table,
        sql: u.sqlText,
        reason: u.reason,
        cause: UNPARSED_STATEMENT_CAUSE,
        affectedRules: [f.ruleId],
        withheldAt: { file: f.file, line: f.line },
      },
    });
  }
  return { findings: kept, diagnostics };
}
