/**
 * The style index: the `style_*` tables that invariants (style-mechanism,
 * no-raw-values), search (CSS property / value / mechanism filters) and the
 * code map query.
 *
 * It is written from the phase model's `style-declarations` fact and nothing
 * else: the fact's producers are the only code that reads a style file, so a
 * table row and a styles rule always judge the same declaration. This module
 * parses nothing and reads no file.
 */
import type { SqliteDatabase, SqliteStatement } from '../sqlite/types.js';
import type { StyleDeclarationsFile } from '../facts/styles.js';

const SQL_CLEAR_FILE = [
  'DELETE FROM style_declarations WHERE file_path = ?',
  'DELETE FROM style_class_usage WHERE file_path = ?',
  'DELETE FROM style_tokens WHERE file_path = ?',
  'DELETE FROM style_defined_classes WHERE file_path = ?',
];
const SQL_CLEAR_ALL = [
  'DELETE FROM style_declarations',
  'DELETE FROM style_class_usage',
  'DELETE FROM style_tokens',
  'DELETE FROM style_defined_classes',
];
const SQL_INSERT_DECL = `
  INSERT INTO style_declarations
    (property, raw_value, normalized_value, mechanism, file_path, line,
     context, variant_context, token_ref, content_hash)
  VALUES
    (@property, @rawValue, @normalizedValue, @mechanism, @filePath, @line,
     @context, @variantContext, @tokenRef, NULL)
`;
const SQL_INSERT_CLASS = 'INSERT OR IGNORE INTO style_defined_classes (class_name, file_path) VALUES (?, ?)';
const SQL_INSERT_USAGE = `
  INSERT INTO style_class_usage (class_name, file_path, line, mechanism, unresolvable)
  VALUES (@className, @filePath, @line, @mechanism, @unresolvable)
`;
const SQL_INSERT_TOKEN = `
  INSERT INTO style_tokens (name, value, file_path, mechanism)
  VALUES (@name, @value, @filePath, @mechanism)
`;

/** The prepared insert statements, one per table. */
interface InsertStatements {
  decl: SqliteStatement;
  usage: SqliteStatement;
  token: SqliteStatement;
  definedClass: SqliteStatement;
}

/**
 * Replace the style index with the rows of one run's `style-declarations`
 * fact, in one transaction.
 *
 * A full run replaces every row, so a file that is gone or lost its styles
 * leaves none behind. A scoped run replaces only the rows of the files it
 * audited (`auditedFiles`) and leaves every other file's rows as they were.
 *
 * @param rawDb - The code index database.
 * @param fragments - The run's `style-declarations` fact, one fragment per file
 *   plus any declaration-free fragment (the Tailwind theme).
 * @param auditedFiles - The files this run audited.
 * @param scoped - Whether the run audited only part of the project.
 * @returns The number of declaration rows written.
 */
export function writeStyleIndex(
  rawDb: SqliteDatabase,
  fragments: readonly StyleDeclarationsFile[],
  auditedFiles: readonly string[],
  scoped: boolean,
): number {
  const inserts: InsertStatements = {
    decl: rawDb.prepare(SQL_INSERT_DECL),
    usage: rawDb.prepare(SQL_INSERT_USAGE),
    token: rawDb.prepare(SQL_INSERT_TOKEN),
    definedClass: rawDb.prepare(SQL_INSERT_CLASS),
  };
  let written = 0;
  rawDb.transaction(() => {
    clearRows(rawDb, fragments, auditedFiles, scoped);
    for (const fragment of fragments) written += insertFragment(inserts, fragment);
  })();
  return written;
}

/**
 * Remove the rows this write replaces: every row on a full run; on a scoped
 * run, the audited files' rows and the rows of any file a fragment names
 * (the theme's tokens are keyed by its config file).
 */
function clearRows(
  rawDb: SqliteDatabase,
  fragments: readonly StyleDeclarationsFile[],
  auditedFiles: readonly string[],
  scoped: boolean,
): void {
  if (!scoped) {
    for (const sql of SQL_CLEAR_ALL) rawDb.prepare(sql).run();
    return;
  }
  const clears = SQL_CLEAR_FILE.map((sql) => rawDb.prepare(sql));
  const files = new Set(auditedFiles);
  for (const fragment of fragments) for (const token of fragment.tokens) files.add(token.filePath);
  for (const file of files) for (const clear of clears) clear.run(file);
}

/** Insert one fragment's rows; returns the number of declarations. */
function insertFragment(inserts: InsertStatements, fragment: StyleDeclarationsFile): number {
  for (const d of fragment.declarations) {
    inserts.decl.run({
      property: d.property,
      rawValue: d.rawValue,
      normalizedValue: d.normalizedValue ? JSON.stringify(d.normalizedValue) : null,
      mechanism: d.mechanism,
      filePath: d.filePath,
      line: d.line,
      context: d.context ?? null,
      variantContext: d.variantContext ?? null,
      tokenRef: d.tokenRef ?? null,
    });
  }
  for (const u of fragment.classUsage) {
    inserts.usage.run({ className: u.className, filePath: u.filePath, line: u.line, mechanism: u.mechanism, unresolvable: u.unresolvable ? 1 : 0 });
  }
  for (const t of fragment.tokens) {
    inserts.token.run({ name: t.name, value: t.value, filePath: t.filePath, mechanism: t.mechanism });
  }
  for (const c of fragment.definedClasses) inserts.definedClass.run(c.className, c.filePath);
  return fragment.declarations.length;
}
