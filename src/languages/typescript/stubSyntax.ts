/**
 * TypeScript / JavaScript answers to the placeholder walk: a stub body is a
 * lone `throw new Error("not implemented")`; an empty `catch {}` swallows.
 */
import type { StubSyntax } from '../readers/stubBodies.js';
import { TS_FUNCTION_SCOPES } from './functionNodes.js';

/** A function's own name: a declaration's identifier, a method's (private) property name. */
const OWN_NAMES = new Set(['identifier', 'property_identifier', 'private_property_identifier']);

/** TypeScript / JavaScript syntax for findStubBodies, and the reader's default for a language without its own. */
export const TS_STUB_SYNTAX: StubSyntax = {
  isFunction: (n) => TS_FUNCTION_SCOPES.has(n.type),
  statementsOf: (block) => block,
  failure(statement) {
    if (statement.type !== 'throw_statement') return null;
    const thrown = (statement.children ?? []).find((c) => !['throw', ';', 'comment'].includes(c.type));
    return thrown?.type === 'new_expression' ? thrown : null;
  },
  isEmptyCatch(n) {
    if (n.type !== 'catch_clause') return false;
    const block = n.children?.find((c) => c.type === 'statement_block');
    return !!block && (block.children ?? []).every((c) => c.type === '{' || c.type === '}');
  },
  bodyOf: (fn) => fn.children?.find((c) => c.type === 'statement_block'),
  isAbstractMember: (fn, parents) => fn.type === 'method_definition' && parents.some((p) => p.type === 'abstract_class_declaration'),
  ownName: (fn) => fn.children?.find((c) => OWN_NAMES.has(c.type)),
  binderName: (parent) => (parent?.type === 'variable_declarator' || parent?.type === 'pair' ? parent.children?.[0] : undefined),
  isString: (n) => n.type === 'string' || n.type === 'template_string',
  returnedValues: (statement, named) => (statement.type === 'return_statement' ? named(statement).filter((c) => c.type !== 'return') : null),
};
