/**
 * The ORM and query-builder method names recognised across languages.
 */

/** ORM method patterns — fixed API surface for ORM recognition (Spec 21 R1) */
export const ORM_METHODS: ReadonlySet<string> = new Set([
  'find',
  'findOne',
  'findMany',
  'findFirst',
  'findUnique',
  'select',
  'insert',
  'insertMany',
  'update',
  'updateOne',
  'updateMany',
  'delete',
  'deleteOne',
  'deleteMany',
  'from',
  'where',
  'join',
  'leftJoin',
  'rightJoin',
  'innerJoin',
  'create',
  'createMany',
  'aggregate',
  'count',
  'distinct',
  'execute',
  'query',
  // Kysely builder verbs (camelCase SQL, absent from the SQL-keyword path).
  'selectFrom',
  'selectAll',
  'insertInto',
  'updateTable',
  'deleteFrom',
  'executeTakeFirst',
  'executeTakeFirstOrThrow',
  'values',
  'set',
  'onConflict',
  'returning',
  'whereRef',
]);

/**
 * True when a method name is an ORM method. The one ecosystem predicate a caller
 * above the resolution interface needs: `dbMethodInMemberChain` (inside the
 * implementation) reads `ORM_METHODS` directly, but the data-access analyzer's
 * query-compiler discriminator (`isSqlStringConstruction`) must not read the set
 * itself. `ORM_METHODS` is mixed-case (`findUnique`, `selectFrom`), so the match
 * tests both the lowercased form (for lowercase entries like `find`/`select`/`set`)
 * and the raw name (for camelCase entries).
 */
export function isOrmMethod(method: string): boolean {
  const lower = method.toLowerCase();
  return ORM_METHODS.has(lower) || ORM_METHODS.has(method);
}
