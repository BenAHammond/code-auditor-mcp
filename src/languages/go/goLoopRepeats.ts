/**
 * Which of the loops around a Go node run it again on every pass. A loop
 * encloses plenty that it runs at most once, or never runs itself:
 *
 * - its range expression and init statement;
 * - a block that then leaves the loop (`if err != nil { mark(id); return err }`);
 * - a branch for one named element (`if path == "title"`, `case "title":`);
 * - a function literal it only stores in a field or a variable;
 * - a function literal it hands to a concurrency limit (`g.Go` on an errgroup
 *   with `SetLimit`, or a goroutine that takes a slot of a semaphore channel):
 *   a bounded, concurrent per-item fetch, the deliberate form of one query per item.
 *
 * A loop that advances by a batch (`i += size`) repeats per batch, not per item,
 * and is left out too.
 */

import type { ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';

type Raw = ReturnType<typeof getRawNode>;

const SWITCHES = new Set(['expression_switch_statement', 'type_switch_statement', 'select_statement']);

const LITERALS = new Set(['interpreted_string_literal', 'raw_string_literal', 'int_literal', 'rune_literal']);

/** Does the loop advance by more than one? */
function stepsByBatch(loop: Raw): boolean {
  const update = loop.namedChildren.find((c) => c?.type === 'for_clause')?.childForFieldName('update');
  return update?.type === 'assignment_statement' && update.childForFieldName('operator')?.text === '+='
    && update.childForFieldName('right')?.text !== '1';
}

/** Does the loop bind one of `names` to its elements? */
function bindsElement(loop: Raw, names: ReadonlySet<string>): boolean {
  const range = loop.namedChildren.find((c) => c?.type === 'range_clause');
  return range?.childForFieldName('left')?.namedChildren.some((c) => c !== null && names.has(c.text)) ?? false;
}

/** The variable an `x == "literal"` condition tests, if it is one. */
function testedForLiteral(condition: Raw | null): string | undefined {
  if (condition?.type !== 'binary_expression' || condition.childForFieldName('operator')?.text !== '==') return undefined;
  const left = condition.childForFieldName('left');
  const right = condition.childForFieldName('right');
  return left?.type === 'identifier' && right && LITERALS.has(right.type) ? left.text : undefined;
}

/** The variable an `x` switch tests, for a case listing only literals. */
function switchedOnLiteral(clause: Raw): string | undefined {
  const subject = clause.parent?.childForFieldName('value');
  const values = clause.childForFieldName('value')?.namedChildren ?? [];
  return subject?.type === 'identifier' && values.length > 0 && values.every((v) => v && LITERALS.has(v.type))
    ? subject.text
    : undefined;
}

/** Is a function literal called where it stands, or handed to a call
 *  (`go func() { … }()`, `g.Go(func() error { … })`)? */
function runsInPlace(literal: Raw): boolean {
  const holder = literal.parent?.type === 'parenthesized_expression' ? literal.parent.parent : literal.parent;
  return holder?.type === 'call_expression' || holder?.type === 'argument_list';
}

/** Every node under `root` (inclusive) that passes `keep`. */
function descendants(root: Raw, keep: (n: Raw) => boolean): Raw[] {
  const out: Raw[] = [];
  const stack: Raw[] = [root];
  for (let n = stack.pop(); n; n = stack.pop()) {
    if (keep(n)) out.push(n);
    for (const c of n.namedChildren) if (c) stack.push(c);
  }
  return out;
}

/** The channels a subtree receives from (`<-slots`). */
function receivedChannels(root: Raw): Set<string> {
  return new Set(descendants(root, (n) => n.type === 'unary_expression' && n.childForFieldName('operator')?.text === '<-')
    .map((n) => n.childForFieldName('operand')?.text ?? ''));
}

/** The channels a subtree sends to (`slots <- struct{}{}`). */
function sentChannels(root: Raw): Set<string> {
  return new Set(descendants(root, (n) => n.type === 'send_statement').map((n) => n.childForFieldName('channel')?.text ?? ''));
}

/** The receivers a subtree calls `method` on (`g.SetLimit(4)` → `g`). */
function receiversCalling(root: Raw, method: string): Set<string> {
  return new Set(descendants(root, (n) => n.type === 'call_expression').flatMap((n) => {
    const fn = n.childForFieldName('function');
    return fn?.type === 'selector_expression' && fn.childForFieldName('field')?.text === method
      ? [fn.childForFieldName('operand')?.text ?? ''] : [];
  }));
}

/**
 * Does a loop hand this function literal to a concurrency limit? Either
 * `g.Go(func…)` where `g.SetLimit(…)` is called in the same function, or a
 * goroutine that takes and gives back a slot of a channel (sends in the loop
 * or the goroutine, receives in the goroutine), or `sem.Acquire` in the loop
 * with `sem.Release` in the goroutine.
 */
function runsUnderLimit(literal: Raw): boolean {
  const holder = literal.parent?.type === 'parenthesized_expression' ? literal.parent.parent : literal.parent;
  let fn: Raw | null = literal.parent;
  while (fn && fn.type !== 'function_declaration' && fn.type !== 'method_declaration' && fn.type !== 'func_literal') fn = fn.parent;
  if (!fn) return false;
  if (holder?.type === 'argument_list') {
    const callee = holder.parent?.childForFieldName('function');
    if (callee?.type !== 'selector_expression' || callee.childForFieldName('field')?.text !== 'Go') return false;
    return receiversCalling(fn, 'SetLimit').has(callee.childForFieldName('operand')?.text ?? '');
  }
  if (holder?.type !== 'call_expression' || holder.parent?.type !== 'go_statement') return false;
  let loop: Raw | null = holder.parent;
  while (loop && loop.type !== 'for_statement') loop = loop.parent;
  if (!loop) return false;
  const received = receivedChannels(literal);
  const released = receiversCalling(literal, 'Release');
  return [...sentChannels(loop)].some((ch) => ch !== '' && received.has(ch))
    || [...receiversCalling(loop, 'Acquire')].some((sem) => sem !== '' && released.has(sem));
}

/** Does a loop's header run `child` only once, before the first pass? */
function runsBeforeLoop(header: Raw, child: Raw): boolean {
  return header.type === 'range_clause'
    || (header.type === 'for_clause' && child.id === header.childForFieldName('initializer')?.id);
}

/**
 * The loops that run a node again on every pass.
 *
 * @param node - A node of a Go file, usually a call.
 * @returns The loops, innermost first; empty when none repeats it.
 */
export function goRepeatingLoops(node: ASTNode): ASTNode[] {
  const loops: ASTNode[] = [];
  const onlyFor = new Set<string>();
  let returns = false;
  let breaks = false;
  let before = false;
  for (let child = node, at = node.parent; at; child = at, at = at.parent) {
    const raw = getRawNode(at);
    if (raw.type === 'func_literal') {
      if (!runsInPlace(raw) || runsUnderLimit(raw)) return loops;
      returns = breaks = false;
    } else if (raw.type === 'statement_list' || raw.type === 'block') {
      const last = raw.namedChildren.filter((c) => c && c.type !== 'comment').at(-1);
      if (last?.type === 'return_statement') returns = true;
      if (last?.type === 'break_statement') breaks = true;
    } else if (SWITCHES.has(raw.type)) {
      // A `break` below this point leaves the switch, not the loop.
      breaks = false;
    } else if (raw.type === 'expression_case') {
      const name = switchedOnLiteral(raw);
      if (name) onlyFor.add(name);
    } else if (raw.type === 'if_statement' && getRawNode(child).id === raw.childForFieldName('consequence')?.id) {
      const name = testedForLiteral(raw.childForFieldName('condition'));
      if (name) onlyFor.add(name);
    } else if (runsBeforeLoop(raw, getRawNode(child))) {
      before = true;
    } else if (raw.type === 'for_statement') {
      if (!returns && !breaks && !before && !bindsElement(raw, onlyFor) && !stepsByBatch(raw)) loops.push(at);
      breaks = before = false;
    }
  }
  return loops;
}
