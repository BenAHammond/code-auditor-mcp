/**
 * Spec 68 §9 — the `error-bindings`, `concurrency-primitives` and
 * `channel-operations` producers.
 *
 * Re-homes the former Go subprocess's non-SOLID function walks
 * (`runErrorAnalysis`, `runGoroutineAnalysis`, `runChannelAnalysis`) as
 * plain-data facts. Each walks the tree-sitter Go AST for `function_declaration`
 * / `method_declaration` nodes and projects the inputs the rule's verdict reads:
 *
 *   - `error-bindings` — the byte offsets of every `err` binding-from-a-call and
 *     every "checking" use, plus the named-`err`-result signal (`functionDropsError`);
 *   - `concurrency-primitives` — whether the body has a `go` statement and whether
 *     it carries a synchronization signal (`analyzeConcurrency`);
 *   - `channel-operations` — the unbuffered-channel names (`make(chan T)`) and the
 *     send/receive counts per bare-identifier channel, plus the `go`-statement
 *     signal (`deadlockChannel`).
 *
 * Positions are byte offsets (`ASTNode.range[0]`) — the same total order the Go
 * binary's `token.Pos` byte offsets carried, so the `error-handling` rule's
 * "check strictly between this assign and the next" verdict is identical. No
 * function is skipped by name or file (`*_test.go` is excluded by the default
 * `excludePaths` glob, i.e. configuration); methods are included (the Go binary's `*ast.FuncDecl` covers both free functions and
 * methods). The tree dies with the file; the rules read only this data.
 */

import type { ASTNode } from '../languages/types.js';
import { buildGoImportMap } from '../languages/go/goResolution.js';
import { goNolintCovers } from '../languages/go/goNolint.js';
import { walkAST, getNodeText, getFieldNode } from '../languages/adapterBridge.js';
import type {
  AstFile,
  ErrorBindingsFact,
  ConcurrencyPrimitivesFact,
  ChannelOperationsFact,
} from './types.js';
import { listedArguments } from '../languages/callArguments.js';
import { goroutineRaces } from './goGoroutineRaces.js';
import { goReceiverAccess } from '../languages/go/goReceiverAccess.js';

/** Non-comma children of an `expression_list` / `argument_list` node. */
function listElements(list: ASTNode | undefined): ASTNode[] {
  return (list?.children ?? []).filter((c) => c.type !== ',');
}

/** The parenthesised result `parameter_list` of a function/method, or undefined. */
function resultParamList(node: ASTNode, isMethod: boolean): ASTNode | undefined {
  const children = node.children ?? [];
  const blockIdx = children.findIndex((c) => c.type === 'block');
  if (blockIdx < 0) return undefined;
  const before = children[blockIdx - 1];
  if (!before || before.type !== 'parameter_list') return undefined;
  const paramLists = children.slice(0, blockIdx).filter((c) => c.type === 'parameter_list').length;
  const nonResultLists = isMethod ? 2 : 1;
  if (paramLists <= nonResultLists) return undefined;
  return before;
}

/** The Go binary's `funcDeclHasNamedErr`: the result list names an `err` result. */
function hasNamedErrResult(node: ASTNode, isMethod: boolean, source: string): boolean {
  const results = resultParamList(node, isMethod);
  if (!results) return false;
  for (const decl of results.children ?? []) {
    if (decl.type !== 'parameter_declaration') continue;
    for (const id of decl.children ?? []) {
      if (id.type === 'identifier' && getNodeText(id, source) === 'err') return true;
    }
  }
  return false;
}

/** The function name node (`identifier` for a function, `field_identifier` for a
 *  method), or undefined. */
function nameNodeOf(node: ASTNode): ASTNode | undefined {
  return (node.children ?? []).find((c) => c.type === 'identifier' || c.type === 'field_identifier');
}

/** Visit every function/method with a body, in source order. */
function forEachGoFunction(
  file: AstFile,
  visit: (node: ASTNode, name: string, block: ASTNode, isMethod: boolean) => void,
): void {
  walkAST(file.ast.root, (node) => {
    if (node.type !== 'function_declaration' && node.type !== 'method_declaration') return;
    const isMethod = node.type === 'method_declaration';
    const nameNode = nameNodeOf(node);
    if (!nameNode) return;
    const name = getNodeText(nameNode, file.source);
    const block = (node.children ?? []).find((c) => c.type === 'block');
    if (!block) return;
    visit(node, name, block, isMethod);
  });
}

// ── error-bindings ──────────────────────────────────────────────────────────

/** Assignment statements: their `err` left-hand sides bind or overwrite it. */
const ASSIGNMENT_NODES = new Set(['short_var_declaration', 'assignment_statement']);

/** Nodes whose statements run only on some paths: a block, and each case of a
 *  switch/select (tree-sitter-go gives case bodies no `block` of their own). */
const SCOPE_NODES = new Set(['block', 'expression_case', 'type_case', 'default_case', 'communication_case']);

/**
 * True when a function literal declares its own `err` (a parameter or result,
 * a `var err`, or an `err :=`). Otherwise every `err` in it is the enclosing
 * function's, captured: a deferred `err = fmt.Errorf("…: %w", err)` rewrites
 * the outer result, which is read after the literal returns.
 */
function declaresOwnErr(literal: ASTNode, source: string): boolean {
  let found = false;
  walkAST(literal, (n) => {
    if (found) return;
    const isErr = (c: ASTNode): boolean => c.type === 'identifier' && getNodeText(c, source) === 'err';
    if (n.type === 'parameter_declaration' || n.type === 'var_spec') found = (n.children ?? []).some(isErr);
    else if (n.type === 'short_var_declaration') found = listElements(getFieldNode(n, 'left')).some(isErr);
  });
  return found;
}

/** One body under analysis: a declared function or a function literal in it. */
interface ErrorUnit {
  name: string;
  node: ASTNode;
  body: ASTNode;
  namedErr: boolean;
  /** False for a function literal whose `err` is all captured: nothing to judge. */
  ownsErr: boolean;
}

/**
 * The `err` identifiers on an assignment's left-hand side, and whether the
 * right-hand side calls something (the value can carry an error).
 */
function errTargets(n: ASTNode, source: string): { targets: ASTNode[]; fromCall: boolean } {
  const lhs = listElements(getFieldNode(n, 'left'));
  const rhs = listElements(getFieldNode(n, 'right'));
  return {
    targets: lhs.filter((l) => l.type === 'identifier' && getNodeText(l, source) === 'err'),
    fromCall: rhs.some((e) => e.type === 'call_expression'),
  };
}

/** `fmt` writers whose only error is the destination's: into a
 *  `bytes.Buffer` or `strings.Builder` they cannot fail (go doc: Buffer.Write
 *  and Builder.Write "always return a nil error"). */
const FMT_WRITERS = new Set(['Fprint', 'Fprintf', 'Fprintln']);
const NEVER_FAILING_WRITERS = /^(?:\*?bytes\.Buffer|\*?strings\.Builder)$|^(?:&?(?:bytes\.Buffer|strings\.Builder)\{\}|new\((?:bytes\.Buffer|strings\.Builder)\))$/;

/** Is `name` declared in `body` as a bytes.Buffer / strings.Builder value? */
function isLocalNeverFailingWriter(name: string, body: ASTNode, source: string): boolean {
  let found = false;
  walkAST(body, (n) => {
    if (found) return;
    if (n.type === 'var_spec') {
      const names = (n.children ?? []).filter((c) => c.type === 'identifier').map((c) => getNodeText(c, source));
      const type = getFieldNode(n, 'type');
      found = names.includes(name) && type !== undefined && NEVER_FAILING_WRITERS.test(getNodeText(type, source).replace(/\s+/g, ''));
    } else if (n.type === 'short_var_declaration') {
      const lhs = listElements(getFieldNode(n, 'left')).map((l) => getNodeText(l, source));
      const rhs = listElements(getFieldNode(n, 'right'));
      const i = lhs.indexOf(name);
      found = i >= 0 && rhs[i] !== undefined && NEVER_FAILING_WRITERS.test(getNodeText(rhs[i], source).replace(/\s+/g, ''));
    }
  });
  return found;
}

/**
 * A call whose last left-hand-side slot is `_`, or null. Only a lone call on
 * the right counts, and only a function call (package-qualified or bare): a
 * method's receiver type is unknown here.
 */
function blankDiscard(
  n: ASTNode,
  source: string,
  imports: ReadonlyMap<string, string>,
  body: ASTNode,
): ErrorBindingsFact['discards'][number] | null {
  const lhs = listElements(getFieldNode(n, 'left'));
  const rhs = listElements(getFieldNode(n, 'right'));
  const last = lhs[lhs.length - 1];
  if (rhs.length !== 1 || rhs[0].type !== 'call_expression' || !last || getNodeText(last, source) !== '_') return null;
  const fn = getFieldNode(rhs[0], 'function');
  if (!fn) return null;
  let callee: string;
  let pkg: string | null = null;
  let name: string;
  if (fn.type === 'identifier') {
    callee = name = getNodeText(fn, source);
  } else if (fn.type === 'selector_expression') {
    const operand = getFieldNode(fn, 'operand');
    const field = getFieldNode(fn, 'field');
    if (operand?.type !== 'identifier' || !field) return null;
    pkg = imports.get(getNodeText(operand, source)) ?? null;
    if (pkg === null) return null;
    name = getNodeText(field, source);
    callee = `${pkg}.${name}`;
  } else {
    return null;
  }
  let neverFails = false;
  if (pkg === 'fmt' && FMT_WRITERS.has(name)) {
    const first = listElements(getFieldNode(rhs[0], 'arguments')).find((c) => c.type !== '(' && c.type !== ')');
    const dest = first ? getNodeText(first, source).replace(/^&/, '') : '';
    neverFails = /^[A-Za-z_]\w*$/.test(dest) && isLocalNeverFailingWriter(dest, body, source);
  }
  return { callee, results: lhs.length, line: n.location.start.line, neverFails };
}

/**
 * Read one unit's `err` value flow without entering its function literals,
 * which are queued as units of their own (Go names them `Outer.func1`, …).
 *
 * @returns The fact for the unit.
 */
function errorFlow(
  file: AstFile,
  unit: ErrorUnit,
  queue: ErrorUnit[],
  imports: ReadonlyMap<string, string>,
  lines: readonly string[],
): ErrorBindingsFact {
  const source = file.source;
  const discards: ErrorBindingsFact['discards'] = [];
  // Positions are statement boundaries: a bound value exists from the end of
  // its statement, and an overwrite ends the previous value at the end of its
  // own (`err = wrap(err)` reads the old value on its right-hand side first).
  const assigns: { at: number; blocks: number[] }[] = [];
  const overwrites: { start: number; end: number; blocks: number[] }[] = [];
  const uses: number[] = [];
  const written = new Set<number>(); // start offsets of `err` assignment targets
  let literals = 0;

  const visit = (n: ASTNode, blocks: number[]): void => {
    if (n.type === 'func_literal') {
      const body = (n.children ?? []).find((c) => c.type === 'block');
      literals += 1;
      if (body) {
        queue.push({
          name: `${unit.name}.func${literals}`, node: n, body,
          namedErr: hasNamedErrResult(n, false, source), ownsErr: declaresOwnErr(n, source),
        });
      }
      return;
    }
    const inner = SCOPE_NODES.has(n.type) ? [...blocks, n.range[0]] : blocks;
    if (ASSIGNMENT_NODES.has(n.type)) {
      const discard = blankDiscard(n, source, imports, unit.body);
      // A reviewed `//nolint:errcheck` suppression is the author's verdict.
      if (discard && !goNolintCovers(lines, discard.line, 'errcheck')) discards.push(discard);
      const { targets, fromCall } = errTargets(n, source);
      for (const t of targets) {
        written.add(t.range[0]);
        overwrites.push({ start: n.range[0], end: n.range[1], blocks: inner });
        if (fromCall) assigns.push({ at: n.range[1], blocks: inner });
      }
    } else if (n.type === 'identifier' && !written.has(n.range[0]) && getNodeText(n, source) === 'err') {
      uses.push(n.range[0]); // any read: compare, return, pass, method call, store, send
    } else if (n.type === 'return_statement' && unit.namedErr && listElements((n.children ?? []).find((c) => c.type === 'expression_list')).length === 0) {
      uses.push(n.range[0]); // a bare return propagates the named `err` result
    }
    for (const c of n.children ?? []) visit(c, inner);
  };
  visit(unit.body, []);

  // An overwrite kills an earlier value only when it runs whenever that value
  // was bound: in the same block or an enclosing one, not in a nested branch.
  const isPrefix = (outer: number[], of: number[]): boolean => outer.length <= of.length && outer.every((b, i) => of[i] === b);
  return {
    file: file.file,
    name: unit.name,
    line: unit.node.location.start.line,
    hasNamedErr: unit.namedErr,
    assigns: !unit.ownsErr ? [] : assigns.map((a) => ({
      at: a.at,
      killedAt: overwrites.find((o) => o.start >= a.at && isPrefix(o.blocks, a.blocks))?.end ?? null,
    })),
    uses,
    discards,
  };
}

/**
 * Extract every function's `err` value flow from one Go file: each call-bound
 * `err` assignment with the position of the unconditional overwrite that
 * ends its value (if any), and every read of `err`. Function literals are
 * separate units, so a closure's own `err` never reads as the outer one's.
 *
 * @param file - The parsed Go file whose error bindings are projected.
 * @returns One `ErrorBindingsFact` per function and function literal.
 */
export function extractErrorBindings(file: AstFile): ErrorBindingsFact[] {
  const out: ErrorBindingsFact[] = [];
  const imports = buildGoImportMap(file.ast, file.adapter);
  const lines = file.source.split('\n');
  forEachGoFunction(file, (node, name, block, isMethod) => {
    const queue: ErrorUnit[] = [{ name, node, body: block, namedErr: hasNamedErrResult(node, isMethod, file.source), ownsErr: true }];
    while (queue.length > 0) out.push(errorFlow(file, queue.shift()!, queue, imports, lines));
  });
  return out;
}

// ── concurrency-primitives ──────────────────────────────────────────────────

/** The sync-method selector names that signal synchronization (`syncMethodNames`). */
const SYNC_METHOD_NAMES = new Set([
  'Add',
  'Done',
  'Wait',
  'Lock',
  'Unlock',
  'RLock',
  'RUnlock',
]);

/**
 * Extract every function's goroutine-synchronization signal.
 *
 * @param file - The parsed Go file whose goroutines are inspected.
 * @returns One `ConcurrencyPrimitivesFact` per function (`hasGo`/`hasSync`).
 */
export function extractConcurrencyPrimitives(file: AstFile): ConcurrencyPrimitivesFact[] {
  const out: ConcurrencyPrimitivesFact[] = [];
  forEachGoFunction(file, (node, name, block) => {
    let hasGo = false;
    let hasSync = false;
    walkAST(block, (n) => {
      if (hasGo && hasSync) return;
      if (n.type === 'go_statement') {
        hasGo = true;
      } else if (n.type === 'send_statement') {
        hasSync = true;
      } else if (n.type === 'unary_expression') {
        if (getNodeText(n, file.source).trimStart().startsWith('<-')) hasSync = true;
      } else if (n.type === 'selector_expression') {
        const field = (n.children ?? []).find((c) => c.type === 'field_identifier');
        if (field && SYNC_METHOD_NAMES.has(getNodeText(field, file.source))) hasSync = true;
      }
    });
    const races = hasGo ? goroutineRaces(node, block, file.source) : [];
    const access = goReceiverAccess(node, block, file.source);
    out.push({ file: file.file, name, line: node.location.start.line, hasGo, hasSync, races, access });
  });
  return out;
}

// ── channel-operations ──────────────────────────────────────────────────────

/** The Go binary's `isUnbufferedMakeChan`: `make(chan T)` with one argument. */
function isUnbufferedMakeChan(rhs: ASTNode, source: string): boolean {
  if (rhs.type !== 'call_expression') return false;
  const fn = (rhs.children ?? []).find((c) => c.type === 'identifier');
  if (!fn || getNodeText(fn, source) !== 'make') return false;
  const elements = listedArguments((rhs.children ?? []).find((c) => c.type === 'argument_list'));
  if (elements.length !== 1) return false;
  return elements[0].type === 'channel_type';
}

/**
 * Extract every function's unbuffered-channel + operation counts.
 *
 * @param file - The parsed Go file whose channel operations are projected.
 * @returns One `ChannelOperationsFact` per function (unbuffered names, op counts).
 */
export function extractChannelOperations(file: AstFile): ChannelOperationsFact[] {
  const out: ChannelOperationsFact[] = [];
  forEachGoFunction(file, (node, name, block) => {
    const unbuffered = new Set<string>();
    const ops: Record<string, number> = {};
    let hasGo = false;

    walkAST(block, (n) => {
      if (n.type === 'go_statement') {
        hasGo = true;
        return;
      }
      if (n.type === 'short_var_declaration' || n.type === 'assignment_statement') {
        const lhs = listElements(getFieldNode(n, 'left'));
        const rhs = listElements(getFieldNode(n, 'right'));
        for (let i = 0; i < rhs.length; i++) {
          if (isUnbufferedMakeChan(rhs[i], file.source) && i < lhs.length) {
            const l = lhs[i];
            if (l.type === 'identifier') unbuffered.add(getNodeText(l, file.source));
          }
        }
      } else if (n.type === 'send_statement') {
        const ch = getFieldNode(n, 'channel');
        if (ch && ch.type === 'identifier') {
          const chName = getNodeText(ch, file.source);
          ops[chName] = (ops[chName] ?? 0) + 1;
        }
      } else if (n.type === 'unary_expression') {
        if (getNodeText(n, file.source).trimStart().startsWith('<-')) {
          const operand = getFieldNode(n, 'operand');
          if (operand && operand.type === 'identifier') {
            const chName = getNodeText(operand, file.source);
            ops[chName] = (ops[chName] ?? 0) + 1;
          }
        }
      }
    });

    out.push({
      file: file.file,
      name,
      line: node.location.start.line,
      hasGo,
      unbuffered: [...unbuffered],
      ops,
    });
  });
  return out;
}
