/**
 * Drizzle ORM Adapter — Spec 15 R2
 *
 * Extracts table references and schema definitions from Drizzle ORM code:
 *
 *   Schema:  pgTable('users', { ... }), mysqlTable(...), sqliteTable(...)
 *   Queries:  db.select().from(users), db.insert(users).values(...),
 *             db.update(users).set(...), db.delete(users)
 */

import type { OrmAdapter, OrmTableReference, OrmSchemaDefinition } from './types.js';
import type { AST, ASTNode, LanguageAdapter } from '../types.js';
import { chainRootInTransaction } from '../handedReceiver.js';

// ---------------------------------------------------------------------------
// Table-creation call names
// ---------------------------------------------------------------------------

const TABLE_BUILDERS = new Set([
  'pgTable',
  'mysqlTable',
  'sqliteTable',
]);

// ---------------------------------------------------------------------------
// Query operation method names
// ---------------------------------------------------------------------------

const QUERY_METHODS: Record<string, OrmTableReference['type']> = {
  select: 'select',
  insert: 'insert',
  update: 'update',
  delete: 'delete',
};

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

/**
 * Drizzle adapter.
 */
export class DrizzleAdapter implements OrmAdapter {
  readonly name = 'drizzle';
  readonly fileExtensions = ['.ts', '.tsx', '.js', '.jsx'];

  /**
   * Supports file.
   */
  supportsFile(filePath: string): boolean {
    const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
    return this.fileExtensions.includes(`.${ext}`);
  }

  // ── Table references from query operations ──────────────────────────────

  /**
   * Extract table references.
   * @param adapter
   * @param ast
   * @param sourceCode
   * @returns
   */
  extractTableReferences(
    ast: AST,
    adapter: LanguageAdapter,
    sourceCode: string,
  ): OrmTableReference[] {
    // Every Drizzle reference names a table *object*; it counts only once the
    // run's ORM schema declares that object (`objectOnly`). That, not a
    // per-file import check, keeps `Array.from(map)` and a library's own table
    // object (`usersSync` from `drizzle-orm/neon`) out.
    const references: OrmTableReference[] = [];
    const renames = this.importRenames(ast, adapter, sourceCode);

    // A chain's every call holds the same `.from(t)` text (`db.select().from(t)`
    // and its enclosing `.where(…)`), so one reference is kept per position.
    const seen = new Set<string>();
    for (const call of adapter.findNodes(ast, { custom: (n) => adapter.callTarget(n) !== null })) {
      const ref = this.extractQueryTable(call, adapter, sourceCode, renames);
      if (!ref) continue;
      const key = `${ref.table}|${ref.type}|${ref.location.line}:${ref.location.column}`;
      if (seen.has(key)) continue;
      seen.add(key);
      references.push({ ...ref, objectOnly: true });
    }

    // A table object handed to a call as a property value
    // (`DrizzleAdapter(db, { usersTable: viewer })`) is read and written by
    // the code it is handed to: a facade, as a collection adapter is.
    for (const record of adapter.findNodes(ast, { custom: (n) => adapter.recordParts(n) !== null })) {
      const parts = adapter.recordParts(record);
      if (!parts) continue;
      const handed = isCallArgument(record, adapter);
      for (const { key, value } of parts.entries) {
        if (!value || value === key) continue; // a method, or a `{ name }` shorthand
        const entry = key.parent ?? key;
        const relational = this.relationalPair(entry, key, value, adapter, sourceCode, renames);
        if (relational) {
          references.push(...relational);
          continue;
        }
        if (!handed || !adapter.isIdentifier(value)) continue;
        const name = adapter.getNodeText(value, sourceCode);
        references.push({
          table: renames.get(name) ?? name,
          type: 'reference',
          context: adapter.getNodeText(entry, sourceCode),
          location: value.location.start,
          objectOnly: true,
          origin: 'collection-adapter',
        });
      }
    }

    return references;
  }

  /**
   * Try to extract a table reference from a Drizzle query chain.
   *
   * Pattern: db.select().from(users)  or  db.insert(users).values(...)
   * The table identifier is the argument to .from(), or the argument to
   * insert()/update()/delete() when they take a table directly.
   *
   * Spec 22 R4.2: Each pattern requires companion Drizzle methods in the
   * same expression to avoid matching generic .from()/.insert()/.delete()
   * calls (e.g. Array.from(map), .insert(record), .delete(id)).
   * - .from(identifier) requires .select() in the expression
   * - .insert(identifier) requires .values() in the expression
   * - .update(identifier) already requires .set() — no change needed
   * - .delete(identifier) requires .where() in the expression
   */
  private extractQueryTable(
    node: ASTNode,
    adapter: LanguageAdapter,
    sourceCode: string,
    renames: ReadonlyMap<string, string>,
  ): OrmTableReference | null {
    const text = adapter.getNodeText(node, sourceCode);
    // Where the method sits, not where the call starts: an enclosing call
    // (`retry(() => db.insert(t).values(v))`) contains the same text, and
    // the two must be one reference.
    const at = (index: number): { line: number; column: number } => {
      const before = text.slice(0, index).split('\n');
      const start = node.location.start;
      return before.length === 1
        ? { line: start.line, column: start.column + index }
        : { line: start.line + before.length - 1, column: before[before.length - 1].length + 1 };
    };
    const handed = chainRootInTransaction(node, adapter, sourceCode);
    const local = (ref: { table: string; context: string; index: number }, type: OrmTableReference['type']): OrmTableReference => ({
      table: renames.get(ref.table) ?? ref.table,
      context: ref.context,
      type,
      location: at(ref.index),
      ...(handed ? { handedHandle: true } : {}),
    });

    // Spec 22 R4.2: each method requires a companion in the expression to
    // avoid matching generic .from()/.insert()/.delete() calls.
    // The relational query API: `db.query.monitor.findFirst(…)` reads `monitor`.
    const relational = text.match(/^[\w$.]*\.query\.(\w+)\.(?:findFirst|findMany)\s*\(/);
    if (relational) return { table: renames.get(relational[1]) ?? relational[1], context: relational[0], type: 'select', location: node.location.start };

    const from = this.matchTable(text, 'from', 'select');
    if (from) return local(from, 'select');

    const insert = this.matchTable(text, 'insert', 'values');
    if (insert) return local(insert, 'insert');

    const update = this.matchTable(text, 'update', 'set');
    if (update) return local(update, 'update');

    const del = this.matchTable(text, 'delete', 'where');
    if (del) return local(del, 'delete');

    return null;
  }

  /**
   * The relational API's two halves. In `relations(t, ({ many, one }) => ({
   * components: many(target) }))` the pair declares that `target` is read when
   * a query asks for `components`; in `db.query.t.findMany({ with: {
   * components: true } })` the `with` pair asks for it.
   */
  private relationalPair(
    pair: ASTNode,
    keyNode: ASTNode,
    value: ASTNode,
    adapter: LanguageAdapter,
    sourceCode: string,
    renames: ReadonlyMap<string, string>,
  ): OrmTableReference[] | null {
    const key = adapter.getNodeText(keyNode, sourceCode);
    const requested = key === 'with' ? adapter.recordParts(value) : null;
    if (requested) {
      return requested.entries
        .filter((e) => e.value !== null)
        .map((e) => ({
          table: adapter.getNodeText(e.key, sourceCode),
          type: 'reference' as const,
          context: 'with',
          location: e.key.location.start,
          objectOnly: true,
          withKey: true,
        }));
    }
    const call = adapter.callTarget(value);
    if (!call) return null;
    const kind = call.callee ? adapter.getNodeText(call.callee, sourceCode) : '';
    const target = adapter.callArguments(value).find((a) => adapter.isIdentifier(a));
    if ((kind !== 'many' && kind !== 'one') || !target) return null;
    const name = adapter.getNodeText(target, sourceCode);
    return [{
      table: renames.get(name) ?? name,
      type: 'select',
      context: adapter.getNodeText(pair, sourceCode),
      location: target.location.start,
      objectOnly: true,
      relation: key,
    }];
  }

  /** The file's renamed imports, local name → exported name
   *  (`import { organizations as organizationsTable }`). */
  private importRenames(ast: AST, adapter: LanguageAdapter, sourceCode: string): Map<string, string> {
    const renames = new Map<string, string>();
    for (const imported of adapter.extractImports(ast)) {
      for (const s of imported.specifiers) {
        if (s.alias && !s.isNamespace && s.alias !== s.name) renames.set(s.alias, s.name);
      }
    }
    return renames;
  }

  /** Match `.method(table)` only when the companion method also appears. */
  private matchTable(
    text: string,
    method: string,
    companion: string,
  ): { table: string; context: string; index: number } | null {
    const m = text.match(new RegExp(`\\.${method}\\s*\\(\\s*(\\w+)\\s*\\)`));
    if (!m || m.index === undefined || !new RegExp(`\\.${companion}\\s*\\(`).test(text)) return null;
    return { table: m[1], context: m[0], index: m.index };
  }

  // ── Schema definitions from table builders ──────────────────────────────

  /**
   * Extract schema definitions.
   * @param ast
   * @param adapter
   * @param sourceCode
   * @returns
   */
  extractSchemaDefinitions(
    ast: AST,
    adapter: LanguageAdapter,
    sourceCode: string,
  ): OrmSchemaDefinition[] {
    const definitions: OrmSchemaDefinition[] = [];

    const calls = adapter.findNodes(ast, { custom: (n) => adapter.callTarget(n) !== null });
    for (const call of calls) {
      const def = this.extractTableDefinition(call, adapter, sourceCode);
      if (def) definitions.push(def);
    }

    return definitions;
  }

  /**
   * Extract table name + columns from pgTable/mysqlTable/sqliteTable calls.
   *
   * Pattern: pgTable('tableName', { column: type('name'), ... })
   *   - First arg: string literal → table name
   *   - Second arg: object literal → column definitions
   */
  private extractTableDefinition(
    node: ASTNode,
    adapter: LanguageAdapter,
    sourceCode: string,
  ): OrmSchemaDefinition | null {
    const text = adapter.getNodeText(node, sourceCode);

    // Match table builder call: pgTable('name', { ... })
    const builderMatch = text.match(
      /(pgTable|mysqlTable|sqliteTable)\s*\(\s*['"]([^'"]+)['"]\s*,\s*\{/,
    );
    if (!builderMatch) return null;

    const tableName = builderMatch[2];

    // Extract column definitions from the object literal
    const columns = this.parseColumnDefinitions(text);

    return {
      tableName,
      columns,
      location: node.location.start,
    };
  }

  /**
   * Parse Drizzle column definitions from the table builder's object argument.
   *
   * Pattern: { columnName: type('col_name').notNull(), ... }
   * We extract column name + type name.
   */
  private parseColumnDefinitions(
    text: string,
  ): Array<{ name: string; type: string }> {
    const columns: Array<{ name: string; type: string }> = [];

    // Find the object body: { ... }
    const objMatch = text.match(/\{\s*([\s\S]*)\s*\}\s*\)?/);
    if (!objMatch) return columns;

    const body = objMatch[1];

    // Match each property: columnName: typeCall(...)
    // This is a simplified parser — it handles common Drizzle patterns.
    const propRegex = /(\w+)\s*:\s*(\w+)\s*\(/g;
    let match: RegExpExecArray | null;
    while ((match = propRegex.exec(body)) !== null) {
      const colName = match[1];
      const colType = match[2];
      // Skip common non-column properties
      if (colName === 'id' || !/^(integer|text|varchar|boolean|real|blob|numeric|timestamp|date|time|json|jsonb|serial|bigint|uuid|pgEnum)$/i.test(colType)) {
        // Still include — strict-enough type names from Drizzle
        columns.push({ name: colName, type: colType });
      } else {
        columns.push({ name: colName, type: colType });
      }
    }

    return columns;
  }
}

/** True when `node` is passed directly as an argument of a call. */
function isCallArgument(node: ASTNode, adapter: LanguageAdapter): boolean {
  const call = node.parent?.parent;
  if (!call || !adapter.callTarget(call)) return false;
  return adapter.callArguments(call).some((a) => a.range[0] === node.range[0] && a.range[1] === node.range[1]);
}
