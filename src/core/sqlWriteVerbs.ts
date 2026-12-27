/**
 * The SQL statements that write rows: one table of write verbs, each with the
 * words that introduce its target table. Every reader of SQL text that asks
 * "is this a write, and to which table?" builds its pattern from it, so a verb
 * counts the same in a held statement, a templated one and a sent query.
 */

/** The opening verbs of a statement that writes rows. */
export const SQL_WRITE_VERBS = ['insert', 'update', 'delete', 'merge', 'replace', 'upsert'] as const;

/**
 * Regex source (case-insensitive use): a write verb and the words before its
 * target table: `INSERT [OR <conflict>] INTO`, `UPDATE [OR <conflict> | ONLY]`,
 * `DELETE FROM`, `MERGE INTO`, `REPLACE INTO`, `UPSERT INTO`.
 */
export const SQL_WRITE_TARGET_PHRASE = String.raw`(?:insert\s+(?:or\s+\w+\s+)?into|update(?:\s+or\s+\w+|\s+only)?|delete\s+from|merge\s+into|replace\s+into|upsert\s+into)`;

const WRITE_VERB_START = new RegExp(String.raw`^\s*(?:${SQL_WRITE_VERBS.join('|')})\b`, 'i');

/**
 * Does a statement open with a verb that writes rows?
 * @param sql - The statement text.
 * @returns True for INSERT, UPDATE, DELETE, MERGE, REPLACE and UPSERT statements.
 */
export function opensWithWriteVerb(sql: string): boolean {
  return WRITE_VERB_START.test(sql);
}
