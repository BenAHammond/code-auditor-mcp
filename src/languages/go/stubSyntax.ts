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
  bodyOf: (fn) => fn.children?.find((c) => c.type === 'block'),
  isAbstractMember: () => false,
  ownName: (fn) => fn.children?.find((c) => c.type === 'identifier' || c.type === 'field_identifier'),
  binderName: () => undefined,
  isString: (n) => n.type === 'interpreted_string_literal' || n.type === 'raw_string_literal',
  returnedValues(statement, named) {
    if (statement.type !== 'return_statement') return null;
    const value = named(statement).filter((c) => c.type !== 'return');
    return value.length === 1 && value[0].type === 'expression_list' ? named(value[0]) : value;
  },
};
