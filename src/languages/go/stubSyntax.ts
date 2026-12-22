/**
 * Go's answers to the placeholder walk: a stub body is a lone
 * `panic("not implemented")`; Go has no catch clause.
 */
import type { StubSyntax } from '../readers/stubBodies.js';

const FUNCTIONS = new Set(['function_declaration', 'method_declaration', 'func_literal']);

/** Go's syntax for findStubBodies: the reader picks it for files whose language is go. */
export const GO_STUB_SYNTAX: StubSyntax = {
  isFunction: (n) => FUNCTIONS.has(n.type),
  statementsOf: (block) => (block.children?.length === 1 && block.children[0].type === 'statement_list' ? block.children[0] : block),
  failure(statement, text) {
    const call = statement.type === 'expression_statement' ? statement.children?.[0] : undefined;
    return call?.type === 'call_expression' && text(call.children?.[0] ?? call) === 'panic' ? call : null;
  },
  isEmptyCatch: () => false,
};
