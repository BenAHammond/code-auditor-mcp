/**
 * Which of the loops around a Go node run it again on every pass. A loop
 * encloses plenty that it runs at most once, or never runs itself:
 *
 * - its range expression and init statement;
 * - a block that then leaves the loop (`if err != nil { mark(id); return err }`);
 * - a branch for one named element (`if path == "title"`, `case "title":`);
 * - a function literal it only stores in a field or a variable.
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
      if (!runsInPlace(raw)) return loops;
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
