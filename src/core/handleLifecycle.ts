/**
 * The calls on a database handle that manage the connection rather than run a
 * statement: closing or releasing it sends no query, so a loop of them is not
 * an N+1. One table, compared case-insensitively, so Go's `db.Close()` and
 * Prisma's `$disconnect()` count the same as `pool.end()`.
 */

/** Handle methods that open no round trip for a statement. */
const CONNECTION_LIFECYCLE_METHODS: ReadonlySet<string> = new Set(['close', 'end', 'release', 'disconnect', '$disconnect', 'dispose']);

/**
 * Is a handle method a connection-lifecycle call rather than a query?
 * @param method - The called method's name, or null when the call has none.
 * @returns True for close, end, release, disconnect and dispose, in any case. Not `destroy`:
 *   on an ORM instance (Sequelize `row.destroy()`) it deletes the row.
 */
export function isConnectionLifecycleMethod(method: string | null | undefined): boolean {
  return !!method && CONNECTION_LIFECYCLE_METHODS.has(method.toLowerCase());
}
