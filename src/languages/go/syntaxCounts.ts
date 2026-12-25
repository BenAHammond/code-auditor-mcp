/**
 * Go raw syntax counts: the "dumb" half of each completeness oracle for this
 * grammar (src/phase/oracles.ts pairs each with its fact measure). Counted
 * straight off the tree, independent of the readers.
 */
import type { ReaderFile } from '../readerFile.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { countNodeTypes, type SyntaxCount } from '../syntaxCounts.js';

/** file-symbols (Go) — count the declarations that become symbols: every
 *  function and method declaration, and every struct or interface type spec.
 *  Closures (`func_literal`) are not symbols in Go and are not counted.
 *
 * @param file The parsed Go file to count over.
 * @returns The number of function, method, struct and interface declarations.
 */
export function countGoFileSymbols(file: ReaderFile): number {
  const ast = file.ast;
  return file.adapter.findNodes(ast, {
    custom: (n) => {
      if (n.type === 'function_declaration' || n.type === 'method_declaration') return true;
      if (n.type !== 'type_spec') return false;
      const kind = n.children?.find((c) => c.type === 'struct_type' || c.type === 'interface_type');
      return kind !== undefined;
    },
  }).length;
}

/** imports (Go) — count `import_spec` nodes. */
export const countGoImports = countNodeTypes(['import_spec']);

/** Go function-signals — count Go `function_declaration` + `method_declaration` nodes. */
export const countGoFunctions = countNodeTypes(['function_declaration', 'method_declaration']);

/** Go switches — count Go switch statements. */
export const countGoSwitches = countNodeTypes(['expression_switch_statement', 'type_switch_statement']);

/** type-declarations — count Go `type_spec` nodes (one per declared struct /
 *  interface). */
export const countTypeDeclarations = countNodeTypes(['type_spec']);

/** go-package-bindings — count the *pre-dedup* package-scope binding
 *  declarations: top-level `function_declaration`/`method_declaration` with a
 *  name, plus the named `type_spec`/`var_spec` children of a top-level
 *  `type_declaration`/`var_declaration`, plus each named field of a struct
 *  `type_spec`. This is the number of bindings
 *  `buildGoFileBindings` emits *before* its first-wins dedup — which is a no-op
 *  within a single valid Go file (package-scope names are unique per file), so it
 *  bounds the deduped `bindings.length` exactly. A raw node-type count would
 *  over-count (a `type_spec`/`var_spec` may nest inside a function body), so this
 *  walks the root's named children exactly as the producer does.
 * @param file - The parsed file to count package-scope bindings for.
 * @returns The number of package-scope bindings `buildGoFileBindings` would emit. */
export function countGoPackageBindings(file: ReaderFile): number {
  const astFile = file;
  const root = getRawNode(astFile.ast.root);
  let n = 0;
  for (const decl of root.namedChildren) {
    switch (decl.type) {
      case 'function_declaration':
      case 'method_declaration':
        if (decl.childForFieldName('name')) n++;
        break;
      case 'type_declaration':
        for (const spec of decl.namedChildren) {
          if (spec.type !== 'type_spec' || !spec.childForFieldName('name')) continue;
          n++;
          // A struct's named fields are bound too (`Type.field`).
          const struct = spec.childForFieldName('type');
          if (struct?.type !== 'struct_type') continue;
          for (const list of struct.namedChildren) {
            if (list.type !== 'field_declaration_list') continue;
            for (const field of list.namedChildren) {
              if (field.type === 'field_declaration') n += field.namedChildren.filter((c) => c.type === 'field_identifier').length;
            }
          }
        }
        break;
      case 'var_declaration':
        for (const spec of decl.namedChildren) {
          if (spec.type === 'var_spec' && spec.childForFieldName('name')) n++;
        }
        break;
    }
  }
  return n;
}

/** cross-language-entities — count the entity-declaring node types the
 *  cross-language extractor projects: TS/JS function/method/arrow/interface, and
 *  Go function + type_spec. */
const countCrossLanguageEntities = countNodeTypes(['function_declaration', 'type_spec']);

/** code-block — count the block nodes (functions, classes, control-flow) plus the
 *  fragment nodes (object literals, call expressions) the DRY extractor projects.
 *  Methods are emitted through both the function walk and the class walk, so the
 *  single node count under-counts them (safe); object literals outside a
 *  declarator/assignment value are a residual. */
const countCodeBlocks = countNodeTypes([
  'function_declaration',
  'method_declaration',
  'expression_switch_statement',
  'type_switch_statement',
  'select_statement',
  'if_statement',
  'for_statement',
  'call_expression',
]);

/** security-candidates — count `call_expression` + `template_string` nodes.
 *  Every candidate is either a call (command-injection / dynamic-require) or a
 *  sink-reaching template (unescaped-html), so this upper-bounds the candidate
 *  count. Residual = the large majority of calls/templates that are not
 *  security-relevant. */
const countCalls = countNodeTypes(['call_expression']);

/** loop-queries — count loop nodes. The producer emits one candidate per loop
 *  whose body issues a DB call; this counts every loop. Residual = loops whose
 *  body holds no DB call. */
const countLoops = countNodeTypes(['for_statement']);

/** Call expressions plus string literals (the adapter decides what a string
 *  literal is in each grammar). */
function countCallsAndStrings(file: ReaderFile): number {
  return file.adapter.findNodes(file.ast, { custom: (n) => n.type === 'call_expression' || file.adapter.isStringLiteral(n) }).length;
}

/** Go's raw syntax counts, by the oracle they serve. */
export const GO_SYNTAX_COUNTS: Readonly<Record<string, SyntaxCount>> = {
  fileSymbols: countGoFileSymbols,
  imports: countGoImports,
  fileImports: countGoImports,
  functionIndex: countGoFunctions,
  functions: countGoFunctions,
  switches: countGoSwitches,
  typeDeclarations: countTypeDeclarations,
  packageBindings: countGoPackageBindings,
  crossLanguageEntities: countCrossLanguageEntities,
  codeBlocks: countCodeBlocks,
  securityCandidates: countCalls,
  dataAccessCalls: countCalls,
  loopQueries: countLoops,
  schemaUsage: countCallsAndStrings,
};
