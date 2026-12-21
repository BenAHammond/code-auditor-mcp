/**
 * Bare call statements whose callee may return a promise: a function this
 * file declares async (or `: Promise<…>`), or an imported binding (its
 * exported name and specifier). The floating-promise producer resolves the
 * imported ones against their declaring modules.
 */
import type { ASTNode } from '../types.js';
import type { FloatingCall } from '../../facts/calls.js';
import { tsBindings } from './importedCalls.js';

export type { FloatingCall } from '../../facts/calls.js';

const FUNCTIONS = new Set(['arrow_function', 'function_expression', 'function']);
const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);

/**
 * Whether a function node is declared async or annotated to return a Promise.
 * @param fn - The function node.
 * @param source - The file's source text.
 * @returns True for `async` or a `: Promise<…>` return annotation.
 */
function returnsPromise(fn: ASTNode, source: string): boolean {
  if ((fn.children ?? []).some((c) => c.type === 'async')) return true;
  const annotation = fn.children?.find((c) => c.type === 'type_annotation');
  return annotation !== undefined && /^:\s*Promise\s*</.test(textOf(source, annotation));
}

/**
 * Names this file declares as promise-returning functions.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The function names.
 */
function asyncNames(root: ASTNode, source: string): Set<string> {
  const names = new Set<string>();
  const visit = (n: ASTNode): void => {
    if (n.type === 'function_declaration' && returnsPromise(n, source)) {
      const id = n.children?.find((c) => c.type === 'identifier');
      if (id) names.add(textOf(source, id));
    } else if (n.type === 'variable_declarator') {
      const [id, ...rest] = n.children ?? [];
      const fn = rest.find((c) => FUNCTIONS.has(c.type));
      if (id?.type === 'identifier' && fn && returnsPromise(fn, source)) names.add(textOf(source, id));
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(root);
  return names;
}

/**
 * Every bare call statement of a local async function or an imported binding.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The calls, in source order; imported ones still need their declaration resolved.
 */
export function findFloatingCalls(root: ASTNode, source: string): FloatingCall[] {
  const local = asyncNames(root, source);
  const bindings = tsBindings(root, source);
  const out: FloatingCall[] = [];
  const visit = (n: ASTNode): void => {
    if (n.type === 'expression_statement') {
      const call = (n.children ?? []).find((c) => c.type !== ';' && c.type !== 'comment');
      const callee = call?.type === 'call_expression' ? call.children?.[0] : undefined;
      if (call && callee?.type === 'identifier') {
        const name = textOf(source, callee);
        const at = { line: call.location.start.line, column: call.location.start.column + 1, callee: name };
        if (local.has(name)) out.push({ ...at, local: true });
        else if (bindings.has(name)) out.push({ ...at, local: false, ...bindings.get(name) });
      }
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(root);
  return out;
}
