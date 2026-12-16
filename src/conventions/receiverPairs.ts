/**
 * Usage pairs bound to one value: `s.mu.Lock()` is answered by `s.mu.Unlock()`
 * on the same receiver, not by an `Unlock` on anything. A receiver-bound pair
 * is keyed by method name with a leading `.` (`.Lock` → `.Unlock`), which no
 * project function name carries, so the two kinds of pair never collide.
 *
 * A call counts only when its receiver is a value: a package-qualified call
 * (`fmt.Sprintf`, whose root is an import) or a global object (`console.log`)
 * names a function, not a value that holds state.
 */

import { isMethodOfCallResult } from '../utils/dependencyExtractor.js';

/** Global objects whose methods are functions, not operations on a value. */
const GLOBAL_OBJECTS = new Set([
  'console', 'Math', 'JSON', 'Object', 'Array', 'Promise', 'Number', 'String',
  'Date', 'Reflect', 'process', 'window', 'document', 'globalThis', 'Symbol',
]);

/** The key a receiver-bound pair stores for a method: `.Lock`. */
export function receiverPairKey(method: string): string {
  return `.${method}`;
}

/** Is a mined antecedent or consequent a receiver-bound method key? */
export function isReceiverPairKey(name: string): boolean {
  return name.startsWith('.') && name.length > 1 && !name.slice(1).includes('.');
}

/**
 * A call on a value, split into receiver and method: `s.mu.Lock` →
 * `{ receiver: 's.mu', method: 'Lock' }`. Null for a bare call, a method of a
 * call's result, or a call whose receiver root is an import or a global.
 *
 * @param callee The call as the function index records it.
 * @param imported The local names the calling function imports.
 * @returns The receiver and method, or null.
 */
export function valueMethodCall(
  callee: string,
  imported: ReadonlySet<string>,
): { receiver: string; method: string } | null {
  if (isMethodOfCallResult(callee)) return null;
  const dot = callee.lastIndexOf('.');
  if (dot <= 0 || dot === callee.length - 1) return null;
  const receiver = callee.slice(0, dot);
  const root = receiver.split('.')[0];
  if (imported.has(root) || GLOBAL_OBJECTS.has(root)) return null;
  return { receiver, method: callee.slice(dot + 1) };
}

/**
 * Per receiver, the methods a function calls on it.
 *
 * @param calls The function's calls.
 * @param imported The local names the function imports.
 * @returns Receiver → method names.
 */
export function methodsByReceiver(
  calls: Iterable<string>,
  imported: ReadonlySet<string>,
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const callee of calls) {
    const call = valueMethodCall(callee, imported);
    if (!call) continue;
    const methods = out.get(call.receiver);
    if (methods) methods.add(call.method);
    else out.set(call.receiver, new Set([call.method]));
  }
  return out;
}

/**
 * The receivers a function calls `antecedent` on without calling `consequent`
 * on the same receiver.
 *
 * @param calls The function's calls.
 * @param imported The local names the function imports.
 * @param antecedent The antecedent method (bare, no leading `.`).
 * @param consequent The consequent method (bare).
 * @returns The unanswered receivers, in call order.
 */
export function unansweredReceivers(
  calls: Iterable<string>,
  imported: ReadonlySet<string>,
  antecedent: string,
  consequent: string,
): string[] {
  const out: string[] = [];
  for (const [receiver, methods] of methodsByReceiver(calls, imported)) {
    if (methods.has(antecedent) && !methods.has(consequent)) out.push(receiver);
  }
  return out;
}
