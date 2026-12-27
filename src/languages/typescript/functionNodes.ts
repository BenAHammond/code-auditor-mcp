/**
 * The TypeScript / JavaScript node types that open a function scope: the one
 * definition behind the adapter's isFunction / isMethod and every TS reader
 * that stops at (or collects) function boundaries.
 */

/** Function nodes other than methods: declarations, expressions, arrows, and both generator forms. */
export const TS_FUNCTION_NODES: ReadonlySet<string> = new Set([
  'function_declaration',
  'function_expression',
  'arrow_function',
  'generator_function_declaration',
  'generator_function',
]);

/** Every node that opens a function scope: TS_FUNCTION_NODES plus a class or object method. */
export const TS_FUNCTION_SCOPES: ReadonlySet<string> = new Set([...TS_FUNCTION_NODES, 'method_definition']);
