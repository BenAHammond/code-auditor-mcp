/**
 * The Go `loop-calls` producer: each call a loop makes once per item of some
 * data. Whether the called function runs a query is settled at the corpus
 * stage (see loopCallQueries.ts), where every file's functions are known.
 *
 * A call the loop runs at most once is left out: one in the range expression or
 * the init statement, and one in a block that then leaves the loop
 * (`if err != nil { s.markFailed(id); return err }`). So is one that runs for a
 * single named element (`if path == "title" { … }`, `switch path { case "title": … }`).
 */

import type { ASTNode } from '../languages/types.js';
import { getRawNode } from '../languages/tree-sitter/rawNode.js';
import type { AstFile, LoopCallFact } from './types.js';

type Raw = ReturnType<typeof getRawNode>;

/** The loops a node repeats in, innermost first. */
interface Enclosing {
  /** Loops opened inside the current function literal (or declaration). */
  readonly own: readonly Raw[];
  /** Loops around that literal: a `return` in it does not leave them. */
  readonly outer: readonly Raw[];
  /** Is the nearest thing a `break` leaves a switch or select, not a loop? */
  readonly breakable: boolean;
}

const SWITCHES = new Set(['expression_switch_statement', 'type_switch_statement', 'select_statement']);

const LITERALS = new Set(['interpreted_string_literal', 'raw_string_literal', 'int_literal', 'rune_literal']);

/** Does the loop advance by more than one (`i += batchSize`)? Each pass then
 *  handles a batch, not an item. */
function stepsByBatch(loop: Raw): boolean {
  const update = loop.namedChildren.find((c) => c?.type === 'for_clause')?.childForFieldName('update');
  return update?.type === 'assignment_statement' && update.childForFieldName('operator')?.text === '+='
    && update.childForFieldName('right')?.text !== '1';
}

/** Is a function literal called where it stands, or handed to a call
 *  (`go func() { … }()`, `g.Go(func() error { … })`)? One kept in a field or a
 *  variable runs whenever its holder calls it, not once per pass. */
function runsInPlace(literal: Raw): boolean {
  const holder = literal.parent?.type === 'parenthesized_expression' ? literal.parent.parent : literal.parent;
  return holder?.type === 'call_expression' || holder?.type === 'argument_list';
}

/** The loops still repeated where `name` equals a literal: not the one that
 *  binds `name` to its elements. */
function forOneElement(name: string | undefined, at: Enclosing): Enclosing {
  const others = (loops: readonly Raw[]): Raw[] => loops.filter((loop) => {
    const range = loop.namedChildren.find((c) => c?.type === 'range_clause');
    return !range?.childForFieldName('left')?.namedChildren.some((c) => c?.text === name);
  });
  return { ...at, own: others(at.own), outer: others(at.outer) };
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
  const subject = clause.type === 'expression_case' ? clause.parent?.childForFieldName('value') : null;
  const values = clause.childForFieldName('value')?.namedChildren ?? [];
  return subject?.type === 'identifier' && values.length > 0 && values.every((v) => v && LITERALS.has(v.type))
    ? subject.text
    : undefined;
}

/** The loops still repeated by a statement list, given how it ends. */
function afterExit(list: Raw, at: Enclosing): Enclosing {
  const last = list.namedChildren.filter((c) => c && c.type !== 'comment').at(-1);
  if (last?.type === 'return_statement') return { ...at, own: [] };
  if (last?.type === 'break_statement' && !at.breakable) return { ...at, own: at.own.slice(1) };
  return at;
}

/**
 * Extract one Go file's per-item loop calls.
 *
 * @param file - The parsed Go file.
 * @returns One fact per call by name or selector path inside a loop over data.
 */
export function extractGoLoopCalls(file: AstFile): LoopCallFact[] {
  const out: LoopCallFact[] = [];
  const loopNodes = new Map<number, ASTNode>();
  for (const loop of file.adapter.findNodes(file.ast, { custom: (n) => file.adapter.isLoop(n) })) {
    loopNodes.set(getRawNode(loop).id, loop);
  }
  if (loopNodes.size === 0) return out;

  const overData = (loop: Raw): boolean => {
    const node = loopNodes.get(loop.id);
    return node !== undefined && !stepsByBatch(loop) && file.adapter.describeLoop(node).walks === 'data';
  };

  const record = (call: Raw, at: Enclosing): void => {
    const loops = [...at.own, ...at.outer];
    const callee = call.childForFieldName('function');
    if (!callee || (callee.type !== 'identifier' && callee.type !== 'selector_expression')) return;
    // A literal that loops on its own without data is a worker the outer loop
    // starts (`for range n { go func() { for ctx.Err() == nil { … } }() }`).
    if (!(at.own.length > 0 ? at.own : loops).some(overData)) return;
    out.push({
      file: file.file,
      line: callee.startPosition.row + 1,
      column: callee.startPosition.column + 1,
      call: callee.text.replace(/\s+/g, ''),
      loopLine: loops[0].startPosition.row + 1,
      depth: loops.length,
    });
  };

  const visit = (node: Raw, at: Enclosing): void => {
    if (node.type === 'call_expression') record(node, at);
    for (const child of node.namedChildren) if (child) visit(child, within(node, child, at));
  };

  const within = (node: Raw, child: Raw, at: Enclosing): Enclosing => {
    if (node.type === 'func_literal') return { own: [], outer: runsInPlace(node) ? [...at.own, ...at.outer] : [], breakable: false };
    if (node.type === 'if_statement' && child.id === node.childForFieldName('consequence')?.id) {
      return forOneElement(testedForLiteral(node.childForFieldName('condition')), at);
    }
    if (node.type === 'expression_case') return forOneElement(switchedOnLiteral(node), at);
    if (SWITCHES.has(node.type)) return { ...at, breakable: true };
    if (node.type === 'statement_list' || node.type === 'block') return afterExit(node, at);
    if (node.type === 'for_statement' && child.type !== 'range_clause' && child.type !== 'for_clause') {
      return { ...at, own: [node, ...at.own], breakable: false };
    }
    if (node.type === 'for_clause' && child.id !== node.childForFieldName('initializer')?.id && node.parent) {
      return { ...at, own: [node.parent, ...at.own], breakable: false };
    }
    return at;
  };

  visit(getRawNode(file.ast.root), { own: [], outer: [], breakable: false });
  return out;
}
