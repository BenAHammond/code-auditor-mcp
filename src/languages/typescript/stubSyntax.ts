/**
 * TypeScript / JavaScript answers to the placeholder walk: a stub body is a
 * lone `throw new Error("not implemented")`; an empty `catch {}` swallows.
 */
import type { StubSyntax } from '../readers/stubBodies.js';

const FUNCTIONS = new Set(['function_declaration', 'method_definition', 'function_expression', 'arrow_function', 'generator_function_declaration']);

/** TypeScript / JavaScript syntax for findStubBodies, and the reader's default for a language without its own. */
export const TS_STUB_SYNTAX: StubSyntax = {
  isFunction: (n) => FUNCTIONS.has(n.type),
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
};
