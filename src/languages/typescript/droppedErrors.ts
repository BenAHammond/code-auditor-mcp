/**
 * A catch that drops the error and returns a safe-looking default around I/O —
 * `try { return await db.query(sql) } catch { return [] }` — so a failed read
 * looks like an empty result. CWE-390 (Detection of Error Condition Without
 * Action); the shape follows SonarJS S2486 (a caught error with zero
 * references), narrowed to a body that is only `return <default>` and to a try
 * that does I/O, so a pure parse fallback (`JSON.parse`) is not reported.
 *
 * I/O in the try is an `await`, a `fetch(…)` call, or a call through a binding
 * imported from a Node I/O module (`fs`, `fs/promises`, `child_process`, `net`,
 * `http`, `https`, `dns`). The promise form, `load().catch(() => [])`, is the
 * same drop: a `.catch` handler that ignores its error and only yields a
 * default; the promise is the I/O. Go has no catch: its counterpart,
 * `if err != nil { return nil }`, is `nil-error-return`.
 */
import type { ASTNode } from '../types.js';

/** One catch that returns a default and drops the error. */
import type { DroppedError } from '../../facts/errors.js';
import { TS_FUNCTION_SCOPES } from './functionNodes.js';
import { nodeText } from '../astText.js';
import { pushTo } from '../../core/collections.js';
export type { DroppedError };

const IO_MODULES = new Set(['fs', 'fs/promises', 'child_process', 'net', 'http', 'https', 'dns', 'dns/promises']);
const DEFAULT_LEAVES = new Set(['null', 'undefined', 'number']);

/**
 * The Fetch Standard's Body mixin readers (fetch.spec.whatwg.org, "Body mixin"):
 * `res.json().catch(() => null)` is a parse fallback, like `JSON.parse` in a try.
 */
const BODY_READERS = new Set(['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text']);


/** Every node under `n` that is not inside a nested function. */
function* body(n: ASTNode): Generator<ASTNode> {
  for (const c of n.children ?? []) {
    yield c;
    if (!TS_FUNCTION_SCOPES.has(c.type)) yield* body(c);
  }
}

/** Local names bound by imports or requires of Node I/O modules. */
function ioBindings(root: ASTNode, source: string): Set<string> {
  const names = new Set<string>();
  const fromModule = (spec: string): boolean => IO_MODULES.has(spec.replace(/^node:/, ''));
  for (const n of body(root)) {
    if (n.type === 'import_statement') {
      const from = n.children?.find((c) => c.type === 'string');
      if (!from || !fromModule(nodeText(source, from).slice(1, -1))) continue;
      for (const id of body(n)) if (id.type === 'identifier') names.add(nodeText(source, id));
    } else if (n.type === 'variable_declarator') {
      const value = n.children?.[n.children.length - 1];
      const m = value ? /^require\(\s*['"]([^'"]+)['"]\s*\)$/.exec(nodeText(source, value)) : null;
      if (!m || !fromModule(m[1])) continue;
      const target = n.children?.[0];
      if (target) for (const id of [target, ...body(target)]) if (id.type === 'identifier' || id.type === 'shorthand_property_identifier_pattern') names.add(nodeText(source, id));
    }
  }
  return names;
}

/** The I/O construct a try block performs, or undefined. */
function ioIn(block: ASTNode, source: string, io: ReadonlySet<string>): string | undefined {
  for (const n of body(block)) {
    if (n.type === 'await_expression') return 'await';
    if (n.type !== 'call_expression') continue;
    const callee = n.children?.[0];
    if (!callee) continue;
    const name = nodeText(source, callee).replace(/\s+/g, '');
    const root = name.split(/[.(]/)[0];
    if (name === 'fetch' || io.has(root)) return name.split('(')[0];
  }
  return undefined;
}

/**
 * Whether `n` is a stand-in value: a number, `null`/`undefined`, a token-like
 * string, `[]` or `{}`. A boolean is not: `return false` is a probe's or a
 * success flag's answer, which tells the caller it failed. Nor is a string with
 * whitespace: a sentence addressed to a reader reports the failure.
 */
function isDefault(n: ASTNode, source: string): boolean {
  if (DEFAULT_LEAVES.has(n.type)) return true;
  if (n.type === 'string') return !/\s/.test(nodeText(source, n).slice(1, -1));
  if (n.type === 'identifier') return nodeText(source, n) === 'undefined';
  if (n.type === 'template_string') return !(n.children ?? []).some((c) => c.type === 'template_substitution') && !/\s/.test(nodeText(source, n).slice(1, -1));
  if (n.type === 'array' || n.type === 'object') return !(n.children ?? []).some((c) => !['[', ']', '{', '}', ','].includes(c.type));
  if (n.type === 'unary_expression') return /^-\s*\d/.test(nodeText(source, n));
  return false;
}

/**
 * The default a `.catch(handler)` or `.then(ok, handler)` call yields while ignoring the error, or
 * undefined: the handler's sole parameter is absent or unused, and its body is
 * a default expression or a block that only returns one. Whether anything reads
 * the result is the caller's question (see `discardedExpression`): `undefined` is a
 * default like `null` when it is read, as in `const bound = await
 * lookup().catch(() => undefined)`, where a failed lookup reads as "none".
 * @param call - A call_expression.
 * @param source - The file's source text.
 * @returns The default node and the promise's call text, or undefined.
 */
function promiseCatch(call: ASTNode, source: string): { value: ASTNode; io: string } | undefined {
  const callee = call.children?.[0];
  const prop = callee?.type === 'member_expression' ? callee.children?.[callee.children.length - 1] : undefined;
  const name = prop ? nodeText(source, prop) : '';
  if (!callee || (name !== 'catch' && name !== 'then')) return undefined;
  const args = (call.children?.find((c) => c.type === 'arguments')?.children ?? []).filter((c) => !['(', ')', ','].includes(c.type));
  // `.catch(onRejected)` or `.then(onFulfilled, onRejected)`: the rejection handler.
  if (args.length !== (name === 'catch' ? 1 : 2)) return undefined;
  const handler = args[args.length - 1];
  if (handler.type !== 'arrow_function' && handler.type !== 'function_expression') return undefined;
  const fnBody = handler.children?.[handler.children.length - 1];
  if (!fnBody) return undefined;
  let value: ASTNode | undefined = fnBody;
  if (fnBody.type === 'statement_block') {
    const statements = (fnBody.children ?? []).filter((c) => c.type !== '{' && c.type !== '}');
    value = statements.length === 1 && statements[0].type === 'return_statement' ? (statements[0].children ?? []).find((c) => c.type !== 'return' && c.type !== ';') : undefined;
  } else if (fnBody.type === 'parenthesized_expression') {
    value = fnBody.children?.find((c) => c.type !== '(' && c.type !== ')');
  }
  if (!value || !isDefault(value, source)) return undefined;
  const receiver = callee.children?.[0];
  const reader = receiver?.type === 'call_expression' ? receiver.children?.[0] : undefined;
  const method = reader?.type === 'member_expression' ? reader.children?.[reader.children.length - 1] : undefined;
  if (method && BODY_READERS.has(nodeText(source, method))) return undefined;
  const params = handler.children?.find((c) => c.type === 'formal_parameters');
  const param = handler.children?.find((c) => c.type === 'identifier') ?? params?.children?.find((c) => c.type !== '(' && c.type !== ')' && c.type !== ',');
  if (param && [...body(fnBody)].some((n) => n.type === 'identifier' && nodeText(source, n) === nodeText(source, param).replace(/:.*$/s, '').trim())) return undefined;
  const io = receiver ? nodeText(source, receiver).replace(/\s+/g, '').split('(')[0] + '(…)' : 'promise';
  return { value, io };
}

/**
 * What a statement evaluates only for its effect, or undefined: its expression,
 * under any `await`, `void` or parentheses, when that is a call or a bare name.
 * `await notify().catch(() => null);` discards the default, so no failed read is
 * passed off as a result; best-effort side effects look like this. A bare name
 * (`await pending;`) discards a promise kept earlier only for sequencing.
 * @param statement - An expression_statement.
 * @param source - The file's source text.
 * @returns The discarded call_expression or identifier, if any.
 */
function discardedExpression(statement: ASTNode, source: string): ASTNode | undefined {
  let n = statement.children?.find((c) => c.type !== ';');
  while (n) {
    if (n.type === 'call_expression' || n.type === 'identifier') return n;
    if (n.type === 'await_expression' || n.type === 'parenthesized_expression') {
      n = n.children?.find((c) => !['await', '(', ')'].includes(c.type));
    } else if (n.type === 'unary_expression' && nodeText(source, n).startsWith('void')) {
      n = n.children?.[n.children.length - 1];
    } else {
      return undefined;
    }
  }
  return undefined;
}

/**
 * The promises a `waitUntil(…)` call is handed: Cloudflare Workers'
 * `ctx.waitUntil`, a service worker's `event.waitUntil` and Vercel's
 * `waitUntil` keep the work running past the response and ignore the
 * promise's value, so a `.catch` default there is never read as a result.
 * @param call - A call_expression.
 * @param source - The file's source text.
 * @returns The argument calls (and bare names), unwrapped from await and parentheses.
 */
function waitUntilArguments(call: ASTNode, source: string): ASTNode[] {
  const callee = call.children?.[0];
  const name = callee?.type === 'member_expression' ? callee.children?.[callee.children.length - 1] : callee;
  if (!name || nodeText(source, name) !== 'waitUntil') return [];
  const args = call.children?.find((c) => c.type === 'arguments')?.children ?? [];
  const out: ASTNode[] = [];
  for (const arg of args) {
    let a: ASTNode | undefined = arg;
    while (a && (a.type === 'await_expression' || a.type === 'parenthesized_expression')) {
      a = a.children?.find((c) => !['await', '(', ')'].includes(c.type));
    }
    if (a && (a.type === 'call_expression' || a.type === 'identifier')) out.push(a);
  }
  return out;
}

/** `n` under any `await` and parentheses. */
function unwrapped(n: ASTNode | undefined): ASTNode | undefined {
  while (n && (n.type === 'await_expression' || n.type === 'parenthesized_expression')) {
    n = n.children?.find((c) => !['await', '(', ')'].includes(c.type));
  }
  return n;
}

/**
 * The promise whose value a `.then(callback)` call never reads, or undefined:
 * the receiver of `.then(() => …)`, a fulfilment callback that takes no
 * parameter (`Promise.race([cleared, timeout]).then(() => leave())`).
 */
function thenIgnoringValue(call: ASTNode, source: string): ASTNode | undefined {
  const callee = call.children?.[0];
  if (callee?.type !== 'member_expression' || nodeText(source, callee.children?.[callee.children.length - 1] as ASTNode) !== 'then') return undefined;
  const callback = call.children?.find((c) => c.type === 'arguments')?.children?.find((c) => !['(', ')', ','].includes(c.type));
  if (!callback || !TS_FUNCTION_SCOPES.has(callback.type)) return undefined;
  const params = callback.children?.find((c) => c.type === 'formal_parameters');
  const takesNone = params ? !(params.children ?? []).some((c) => !['(', ')', ','].includes(c.type)) : false;
  return takesNone ? unwrapped(callee.children?.[0]) : undefined;
}

/** The receiver of a `.finally(…)` call, unwrapped, or undefined. */
function finallyReceiver(call: ASTNode, source: string): ASTNode | undefined {
  const callee = call.children?.[0];
  if (callee?.type !== 'member_expression' || nodeText(source, callee.children?.[callee.children.length - 1] as ASTNode) !== 'finally') return undefined;
  return unwrapped(callee.children?.[0]);
}

/** The elements of a `Promise.race|all|allSettled|any([…])` call's array, unwrapped; empty for any other call. */
function combinedPromises(call: ASTNode, source: string): ASTNode[] {
  const callee = call.children?.[0];
  if (!callee || !/^Promise\.(?:race|all|allSettled|any)$/.test(nodeText(source, callee).replace(/\s+/g, ''))) return [];
  const array = call.children?.find((c) => c.type === 'arguments')?.children?.find((c) => c.type === 'array');
  return (array?.children ?? []).map(unwrapped).filter((e): e is ASTNode => e?.type === 'call_expression' || e?.type === 'identifier');
}

/** The promise call a `const f = (…) => call(…)` declarator's arrow returns as its expression body, with the bound name. */
function boundPromiseFunction(declarator: ASTNode): { name: ASTNode; call: ASTNode } | undefined {
  const name = declarator.children?.[0];
  const value = declarator.children?.[declarator.children.length - 1];
  if (name?.type !== 'identifier' || value?.type !== 'arrow_function') return undefined;
  const result = unwrapped(value.children?.[value.children.length - 1]);
  return result?.type === 'call_expression' ? { name, call: result } : undefined;
}

/**
 * The names a file exports: `export const f = …`, `export function f`,
 * `export { f, g as h }`, any name an export statement's value reaches
 * (`export const api = { load }`, `export default { load: load }`), and CommonJS `module.exports = { f }` /
 * `exports.f =`, and every name a top-level `const` the file exports reaches
 * (`const api = { load }; export default api`). (`export default f` is a use of
 * `f` that is not a discarded call, which already keeps it from being excused.)
 * Their callers include other files, so how this file uses them proves nothing
 * about whether a value they return is read.
 */
function exportedNames(root: ASTNode, source: string): Set<string> {
  const out = new Set<string>();
  for (const stmt of root.children ?? []) {
    const text = nodeText(source, stmt);
    if (stmt.type === 'export_statement') {
      for (const n of body(stmt)) {
        if (n.type === 'variable_declarator' && n.children?.[0]?.type === 'identifier') out.add(nodeText(source, n.children[0]));
        if (n.type === 'function_declaration') {
          const id = n.children?.find((c) => c.type === 'identifier');
          if (id) out.add(nodeText(source, id));
        }
        if (n.type === 'export_specifier') {
          const local = n.children?.find((c) => c.type === 'identifier');
          if (local) out.add(nodeText(source, local));
        }
        if (n.type === 'shorthand_property_identifier' || n.type === 'identifier') out.add(nodeText(source, n));
      }
    } else if (/^\s*(?:module\.)?exports\b/.test(text)) {
      for (const m of text.matchAll(/[A-Za-z_$][\w$]*/g)) out.add(m[0]);
    }
  }
  // An exported top-level binding exports what its value reaches, transitively.
  const values = new Map<string, ASTNode>();
  for (const stmt of root.children ?? []) {
    if (stmt.type !== 'lexical_declaration' && stmt.type !== 'variable_declaration') continue;
    for (const d of stmt.children ?? []) {
      const id = d.type === 'variable_declarator' ? d.children?.[0] : undefined;
      const value = d.children?.[d.children.length - 1];
      if (id?.type === 'identifier' && value && value !== id) values.set(nodeText(source, id), value);
    }
  }
  const pending = [...out];
  while (pending.length > 0) {
    const value = values.get(pending.pop() as string);
    if (!value || value.type === 'arrow_function' || value.type === 'function_expression') continue;
    for (const n of body(value)) {
      if (n.type !== 'shorthand_property_identifier' && n.type !== 'identifier') continue;
      const name = nodeText(source, n);
      if (!out.has(name)) { out.add(name); pending.push(name); }
    }
  }
  return out;
}

/** The call a `const x = [await] call(…)` declarator binds, with the bound name. */
function boundCall(declarator: ASTNode): { name: ASTNode; call: ASTNode } | undefined {
  const name = declarator.children?.[0];
  let value = declarator.children?.[declarator.children.length - 1];
  if (!name || name.type !== 'identifier' || !value || value === name) return undefined;
  while (value && (value.type === 'await_expression' || value.type === 'parenthesized_expression')) {
    value = value.children?.find((c) => !['await', '(', ')'].includes(c.type));
  }
  return value?.type === 'call_expression' ? { name, call: value } : undefined;
}

/**
 * Every catch in one parsed TS/JS file that drops the error and returns a
 * default around I/O.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The catches, in source order.
 */
export function findDroppedErrors(root: ASTNode, source: string): DroppedError[] {
  const io = ioBindings(root, source);
  const out: DroppedError[] = [];
  // Promise-form candidates keep their call so a discarded result can be
  // filtered once the whole file is walked (a later `await pending;` decides).
  const promiseCalls = new Map<DroppedError, ASTNode>();
  const discarded = new Set<ASTNode>();
  const bindings: { name: ASTNode; call: ASTNode }[] = [];
  const functions: { name: ASTNode; call: ASTNode }[] = [];
  // Each identifier that is the whole callee of a call, mapped to that call.
  const calledAs = new Map<ASTNode, ASTNode>();
  const names = new Map<string, ASTNode[]>();
  const visit = (__n: ASTNode): void => {
    // Iterative: a deep tree must not overflow the stack. Each node's queued
    // children are visited after it, in the order the body queued them.
    const __stack: [ASTNode][] = [[__n]];
    while (__stack.length > 0) {
      const [n] = __stack.pop() as [ASTNode];
      const __next: [ASTNode][] = [];
      const __queue = (q0: ASTNode): void => { __next.push([q0]); };
      ((): void => {
        if (n.type === 'try_statement') check(n);
        if (n.type === 'expression_statement') {
          const e = discardedExpression(n, source);
          if (e) discarded.add(e);
        }
        if (n.type === 'variable_declarator') {
          const b = boundCall(n);
          if (b) bindings.push(b);
          const f = boundPromiseFunction(n);
          if (f) functions.push(f);
        }
        if (n.type === 'identifier') {
          const key = nodeText(source, n);
          pushTo(names, key, n);
        }
        if (n.type === 'call_expression') {
          for (const arg of waitUntilArguments(n, source)) discarded.add(arg);
          // Outer calls are visited first, so whether this call's own value is
          // discarded is already known when its parts are reached.
          // Only when the chain's own result is discarded too: `return write().catch(() => null)
          // .then(() => true)` reads it, and reports a failed write as success.
          const ignored = thenIgnoringValue(n, source);
          if (ignored && discarded.has(n)) discarded.add(ignored);
          // `.finally(cb)` passes its receiver's value through: a discarded one discards the receiver.
          const passed = finallyReceiver(n, source);
          if (passed && discarded.has(n)) discarded.add(passed);
          if (discarded.has(n)) for (const p of combinedPromises(n, source)) discarded.add(p);
          const callee = n.children?.[0];
          if (callee?.type === 'identifier') calledAs.set(callee, n);
          const dropped = promiseCatch(n, source);
          if (dropped) {
            const entry = { line: dropped.value.location.start.line, column: dropped.value.location.start.column + 1, value: nodeText(source, dropped.value), io: dropped.io };
            out.push(entry);
            promiseCalls.set(entry, n);
          }
        }
        for (const c of n.children ?? []) __queue(c);
      })();
      for (let i = __next.length - 1; i >= 0; i--) __stack.push(__next[i]);
    }
  };
  const check = (tryNode: ASTNode): void => {
    const tryBlock = tryNode.children?.find((c) => c.type === 'statement_block');
    const handler = tryNode.children?.find((c) => c.type === 'catch_clause');
    const block = handler?.children?.find((c) => c.type === 'statement_block');
    if (!tryBlock || !handler || !block) return;
    const statements = (block.children ?? []).filter((c) => c.type !== '{' && c.type !== '}');
    if (statements.length !== 1 || statements[0].type !== 'return_statement') return;
    const ret = statements[0];
    const value = (ret.children ?? []).find((c) => c.type !== 'return' && c.type !== ';');
    if (!value || !isDefault(value, source)) return;
    const binding = handler.children?.find((c) => c.type === 'identifier');
    if (binding && nodeText(source, value) === nodeText(source, binding)) return;
    const construct = ioIn(tryBlock, source, io);
    if (!construct) return;
    out.push({ line: ret.location.start.line, column: ret.location.start.column + 1, value: nodeText(source, value), io: construct });
  };
  visit(root);
  // A promise kept in a name that is only ever awaited or voided as a bare
  // statement is held for sequencing; its value is never read. Any other use of
  // the name (including one in another scope that shares it) counts as a read.
  for (const { name, call } of bindings) {
    const uses = (names.get(nodeText(source, name)) ?? []).filter((id) => id !== name);
    if (uses.length > 0 && uses.every((id) => discarded.has(id))) discarded.add(call);
  }
  // A function that only returns the promise, every call of which is discarded
  // (`await report(…)` as a statement): its value is never read either. Not an
  // exported one: callers in other files may read it.
  const exported = exportedNames(root, source);
  for (const { name, call } of functions) {
    if (exported.has(nodeText(source, name))) continue;
    const uses = (names.get(nodeText(source, name)) ?? []).filter((id) => id !== name);
    if (uses.length > 0 && uses.every((id) => discarded.has(calledAs.get(id) as ASTNode))) discarded.add(call);
  }
  return out.filter((entry) => {
    const call = promiseCalls.get(entry);
    return !call || !discarded.has(call);
  });
}
