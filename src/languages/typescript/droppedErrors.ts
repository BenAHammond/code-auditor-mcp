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
export type { DroppedError };

const IO_MODULES = new Set(['fs', 'fs/promises', 'child_process', 'net', 'http', 'https', 'dns', 'dns/promises']);
const FUNCTIONS = new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'generator_function_declaration']);
const DEFAULT_LEAVES = new Set(['null', 'undefined', 'number']);

/**
 * The Fetch Standard's Body mixin readers (fetch.spec.whatwg.org, "Body mixin"):
 * `res.json().catch(() => null)` is a parse fallback, like `JSON.parse` in a try.
 */
const BODY_READERS = new Set(['arrayBuffer', 'blob', 'bytes', 'formData', 'json', 'text']);

const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);

/** Every node under `n` that is not inside a nested function. */
function* body(n: ASTNode): Generator<ASTNode> {
  for (const c of n.children ?? []) {
    yield c;
    if (!FUNCTIONS.has(c.type)) yield* body(c);
  }
}

/** Local names bound by imports or requires of Node I/O modules. */
function ioBindings(root: ASTNode, source: string): Set<string> {
  const names = new Set<string>();
  const fromModule = (spec: string): boolean => IO_MODULES.has(spec.replace(/^node:/, ''));
  for (const n of body(root)) {
    if (n.type === 'import_statement') {
      const from = n.children?.find((c) => c.type === 'string');
      if (!from || !fromModule(textOf(source, from).slice(1, -1))) continue;
      for (const id of body(n)) if (id.type === 'identifier') names.add(textOf(source, id));
    } else if (n.type === 'variable_declarator') {
      const value = n.children?.[n.children.length - 1];
      const m = value ? /^require\(\s*['"]([^'"]+)['"]\s*\)$/.exec(textOf(source, value)) : null;
      if (!m || !fromModule(m[1])) continue;
      const target = n.children?.[0];
      if (target) for (const id of [target, ...body(target)]) if (id.type === 'identifier' || id.type === 'shorthand_property_identifier_pattern') names.add(textOf(source, id));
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
    const name = textOf(source, callee).replace(/\s+/g, '');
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
  if (n.type === 'string') return !/\s/.test(textOf(source, n).slice(1, -1));
  if (n.type === 'identifier') return textOf(source, n) === 'undefined';
  if (n.type === 'template_string') return !(n.children ?? []).some((c) => c.type === 'template_substitution') && !/\s/.test(textOf(source, n).slice(1, -1));
  if (n.type === 'array' || n.type === 'object') return !(n.children ?? []).some((c) => !['[', ']', '{', '}', ','].includes(c.type));
  if (n.type === 'unary_expression') return /^-\s*\d/.test(textOf(source, n));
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
  const name = prop ? textOf(source, prop) : '';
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
  if (method && BODY_READERS.has(textOf(source, method))) return undefined;
  const params = handler.children?.find((c) => c.type === 'formal_parameters');
  const param = handler.children?.find((c) => c.type === 'identifier') ?? params?.children?.find((c) => c.type !== '(' && c.type !== ')' && c.type !== ',');
  if (param && [...body(fnBody)].some((n) => n.type === 'identifier' && textOf(source, n) === textOf(source, param).replace(/:.*$/s, '').trim())) return undefined;
  const io = receiver ? textOf(source, receiver).replace(/\s+/g, '').split('(')[0] + '(…)' : 'promise';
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
    } else if (n.type === 'unary_expression' && textOf(source, n).startsWith('void')) {
      n = n.children?.[n.children.length - 1];
    } else {
      return undefined;
    }
  }
  return undefined;
}

/** The call a `const x = [await] call(…)` declarator binds, with the bound name. */
function boundCall(declarator: ASTNode, source: string): { name: ASTNode; call: ASTNode } | undefined {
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
          const b = boundCall(n, source);
          if (b) bindings.push(b);
        }
        if (n.type === 'identifier') {
          const key = textOf(source, n);
          names.set(key, [...(names.get(key) ?? []), n]);
        }
        if (n.type === 'call_expression') {
          const dropped = promiseCatch(n, source);
          if (dropped) {
            const entry = { line: dropped.value.location.start.line, column: dropped.value.location.start.column + 1, value: textOf(source, dropped.value), io: dropped.io };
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
    if (binding && textOf(source, value) === textOf(source, binding)) return;
    const construct = ioIn(tryBlock, source, io);
    if (!construct) return;
    out.push({ line: ret.location.start.line, column: ret.location.start.column + 1, value: textOf(source, value), io: construct });
  };
  visit(root);
  // A promise kept in a name that is only ever awaited or voided as a bare
  // statement is held for sequencing; its value is never read. Any other use of
  // the name (including one in another scope that shares it) counts as a read.
  for (const { name, call } of bindings) {
    const uses = (names.get(textOf(source, name)) ?? []).filter((id) => id !== name);
    if (uses.length > 0 && uses.every((id) => discarded.has(id))) discarded.add(call);
  }
  return out.filter((entry) => {
    const call = promiseCalls.get(entry);
    return !call || !discarded.has(call);
  });
}
