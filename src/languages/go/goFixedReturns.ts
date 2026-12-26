/**
 * Does a call to a function in the same file give back a collection written in
 * the source? `parseKinds("", role)` returns only `[]string{…}` literals once
 * its first parameter is the empty string, whatever `role` is: the loop over
 * its result walks a fixed set, the same as `for … range []string{…}`.
 *
 * The callee's parameters are bound to the call's literal string arguments;
 * the body's returns are collected along every path those bindings leave open.
 * An `if` whose condition the bindings decide follows only the branch that
 * runs; any other branch, `switch` case or loop keeps every path.
 */
import { callArguments, calleeText, isGoStringLiteral, literalText, unparen, type GoSyntaxNode } from './goSyntax.js';

/** The empty-string tests a condition may make of a bound parameter:
 *  `p == ""`, `p != ""`, `strings.TrimSpace(p) != ""`, `len(p) == 0`. */
function decideCondition(cond: GoSyntaxNode, bound: ReadonlyMap<string, string>): boolean | null {
  const c = unparen(cond);
  if (c.type !== 'binary_expression') return null;
  const op = c.childForFieldName('operator')?.text;
  if (op !== '==' && op !== '!=') return null;
  const left = unparen(c.childForFieldName('left') ?? c);
  const right = unparen(c.childForFieldName('right') ?? c);
  const value = (n: GoSyntaxNode): string | number | null => {
    if (isGoStringLiteral(n)) return literalText(n);
    if (n.type === 'int_literal') return Number(n.text);
    if (n.type === 'identifier') return bound.get(n.text) ?? null;
    if (n.type === 'call_expression') {
      const [arg] = callArguments(n);
      const inner = arg ? value(unparen(arg)) : null;
      if (typeof inner !== 'string') return null;
      const callee = calleeText(n);
      if (callee === 'strings.TrimSpace') return inner.trim();
      if (callee === 'len') return inner.length;
    }
    return null;
  };
  const a = value(left);
  const b = value(right);
  if (a === null || b === null) return null;
  return (a === b) === (op === '==');
}

/** The statements of a block, else the node itself as its only statement. */
function statementsOf(node: GoSyntaxNode | null): readonly GoSyntaxNode[] {
  if (!node) return [];
  if (node.type !== 'block') return [node];
  const list = node.namedChildren.find((c) => c.type === 'statement_list');
  return (list ?? node).namedChildren;
}

/**
 * Collects the return statements reachable through `statements` under the
 * bindings. Returns true when every path through them ends in a return
 * (the caller then stops), false when one may fall through.
 */
function collectReturns(statements: readonly GoSyntaxNode[], bound: ReadonlyMap<string, string>, out: GoSyntaxNode[]): boolean {
  for (const s of statements) {
    if (s.type === 'return_statement') { out.push(s); return true; }
    if (s.type === 'if_statement') {
      if (s.childForFieldName('initializer')) { collectAll(s, out); continue; }
      const decided = decideCondition(s.childForFieldName('condition') ?? s, bound);
      const then = statementsOf(s.childForFieldName('consequence'));
      const alt = s.childForFieldName('alternative');
      const otherwise: readonly GoSyntaxNode[] = alt ? (alt.type === 'if_statement' ? [alt] : statementsOf(alt)) : [];
      if (decided === true) { if (collectReturns(then, bound, out)) return true; continue; }
      if (decided === false) { if (collectReturns(otherwise, bound, out)) return true; continue; }
      const thenEnds = collectReturns(then, bound, out);
      const otherEnds = collectReturns(otherwise, bound, out);
      if (thenEnds && otherEnds && alt) return true;
      continue;
    }
    if (s.type === 'expression_switch_statement') {
      const cases = s.namedChildren.filter((c) => c.type === 'expression_case' || c.type === 'default_case');
      const ends = cases.map((c) => collectReturns(c.namedChildren.filter((n) => n.type !== 'expression_list'), bound, out));
      if (cases.some((c) => c.type === 'default_case') && ends.every(Boolean)) return true;
      continue;
    }
    collectAll(s, out);
  }
  return false;
}

/** Every return under a node the bindings do not decide (a loop, a select, a
 *  type switch), skipping function literals, whose returns are their own. */
function collectAll(node: GoSyntaxNode, out: GoSyntaxNode[]): void {
  if (node.type === 'func_literal') return;
  if (node.type === 'return_statement') { out.push(node); return; }
  for (const c of node.namedChildren) collectAll(c, out);
}

/** The value a call argument holds when it is a string written in the source:
 *  a literal, or a constant whose only value is one. */
function literalArgument(arg: GoSyntaxNode, constants: ReadonlyMap<string, string>): string | null {
  const a = unparen(arg);
  if (isGoStringLiteral(a)) return literalText(a);
  if (a.type === 'identifier') return constants.get(a.text) ?? null;
  return null;
}

/** The file's package-level string constants with one literal value each. */
function stringConstants(root: GoSyntaxNode): Map<string, string> {
  const out = new Map<string, string>();
  for (const decl of root.namedChildren) {
    if (decl.type !== 'const_declaration') continue;
    for (const spec of decl.namedChildren) {
      if (spec.type !== 'const_spec') continue;
      const names = spec.namedChildren.filter((c) => c.type === 'identifier');
      const values = spec.childForFieldName('value')?.namedChildren ?? [];
      names.forEach((n, i) => { const v = values[i]; if (v && isGoStringLiteral(v)) out.set(n.text, literalText(v)); });
    }
  }
  return out;
}

/**
 * Is the call one to a function declared in the same file whose every return,
 * reachable once its parameters hold the call's literal string arguments, is a
 * composite literal?
 *
 * @param call A `call_expression` node.
 * @returns True when the result is a collection fixed by the source.
 */
export function goCallReturnsFixedCollection(call: GoSyntaxNode): boolean {
  const callee = call.childForFieldName('function');
  if (!callee || callee.type !== 'identifier') return false;
  let root: GoSyntaxNode = call;
  while (root.parent) root = root.parent;
  const fn = root.namedChildren.find((d) => d.type === 'function_declaration' && d.childForFieldName('name')?.text === callee.text);
  const body = fn?.childForFieldName('body');
  if (!fn || !body) return false;
  const params: string[] = [];
  for (const decl of fn.childForFieldName('parameters')?.namedChildren ?? []) {
    if (decl.type !== 'parameter_declaration') return false; // variadic: arguments do not pair
    const names = decl.namedChildren.filter((c) => c.type === 'identifier').map((c) => c.text);
    params.push(...(names.length > 0 ? names : ['_']));
  }
  const args = callArguments(call);
  if (args.length !== params.length) return false;
  const constants = stringConstants(root);
  const bound = new Map<string, string>();
  params.forEach((p, i) => { const v = literalArgument(args[i], constants); if (v !== null && p !== '_') bound.set(p, v); });
  if (bound.size === 0) return false;
  const returns: GoSyntaxNode[] = [];
  collectReturns(statementsOf(body), bound, returns);
  return returns.length > 0 && returns.every((r) => {
    const values = r.namedChildren.find((c) => c.type === 'expression_list')?.namedChildren ?? r.namedChildren;
    return values.length === 1 && unparen(values[0]).type === 'composite_literal';
  });
}
