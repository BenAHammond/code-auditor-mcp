/**
 * The table-lifecycle rules (`written-never-read`, `read-never-written`) judge
 * a table one-sided from the statements that parsed. A statement the parser
 * rejected contributes no read or write, so a table it touches can look
 * one-sided when it is not. Such a table's verdict is withheld: no finding, and
 * a `cannot-fire` diagnostic naming the unparsed statement as the cause, which
 * the rule's coverage reads as a site it could not judge.
 *
 * Only a statement that supplies the missing half withholds: a table read but
 * never written is withheld only by an unparsed statement that writes it (the
 * table is the target of INSERT INTO / UPDATE / DELETE FROM / MERGE INTO /
 * UPSERT INTO / REPLACE INTO / COPY), and one written but never read only by
 * one that reads it (the table follows FROM / JOIN / USING). An unparsed SELECT
 * is no evidence that anything is written. Targets are read lexically, with
 * comments and string literals removed first, so a keyword in prose or a
 * `REPLACE(…)` call is not a write.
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

/** A table name, possibly schema-qualified and quoted. */
const NAME = String.raw`((?:"[^"]+"|[a-z_][a-z0-9_$]*)(?:\s*\.\s*(?:"[^"]+"|[a-z_][a-z0-9_$]*))*)`;
const WRITE_TARGET = new RegExp(String.raw`\b(?:insert\s+into|delete\s+from|merge\s+into|upsert\s+into|replace\s+into|update(?:\s+only)?|copy)\s+` + NAME, 'g');
const READ_SOURCE = new RegExp(String.raw`\b(?:from|join|using)\s+(?:only\s+)?` + NAME, 'g');

/** The statement's text, lowercased, without comments or string literals. */
function codeOf(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''")
    .toLowerCase();
}

/** The unqualified, unquoted names a pattern captures. */
function namesMatching(code: string, pattern: RegExp): Set<string> {
  const out = new Set<string>();
  for (const m of code.matchAll(pattern)) {
    const last = m[1].split('.').pop()!.trim();
    out.add(last.replace(/^"|"$/g, ''));
  }
  return out;
}

/** The tables an unparsed statement writes and reads, as far as its text shows. */
function touches(sql: string): { writes: Set<string>; reads: Set<string> } {
  const code = codeOf(sql);
  // `DELETE FROM t` names its target after FROM: a write, not a read.
  return {
    writes: namesMatching(code, WRITE_TARGET),
    reads: namesMatching(code.replace(/\bdelete\s+from\b/g, 'delete_from'), READ_SOURCE),
  };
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
  const statements = unparseable.map((u) => ({ u, ...touches(u.sqlText) }));
  const kept: Finding[] = [];
  const diagnostics: CoverageDiagnostic[] = [];
  for (const f of findings) {
    const table = LIFECYCLE_RULES.has(f.ruleId) ? tableOf(f) : null;
    // read-never-written lacks a write; written-never-read lacks a read.
    const missing = f.ruleId === 'cross-domain/read-never-written' ? 'writes' : 'reads';
    const unparsed = table ? statements.find((s) => s[missing].has(table.toLowerCase())) : undefined;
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
