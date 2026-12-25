/**
 * Callee names as the call readers record them: the shared marker for a method
 * called on a value nobody named (a call's result, an element, a literal), and
 * the check for it. Language-neutral
 * string conventions, so the phase and the readers agree without the phase
 * importing a reader.
 */

/** The receiver part of a method called on an unnamed value (`().run`). */
export const CALL_RESULT_RECEIVER = '()';

/**
 * Is this callee a method of an unnamed value (`db.prepare(sql).run()` or
 * `rows[0].map()` -> `().run`, `().map`)? Its receiver is a value nobody named,
 * so it is neither a project function nor an obligation another function could
 * meet.
 *
 * @param callee - A callee name as extractFunctionCalls records it.
 * @returns True for a method of a call's result.
 */
export function isMethodOfCallResult(callee: string): boolean {
  return callee.startsWith(`${CALL_RESULT_RECEIVER}.`);
}
