/**
 * Spec 69 R1 — the completeness oracles a file processor declares.
 *
 * Each oracle is one of two arms: a `counted` count of the fragments a file
 * *should* yield (a cheap, independent upper bound computed from the same input,
 * written for that processor), or an explicit `none` with the reason no statable
 * oracle exists. `none` is not an exemption — it is the report that closes the
 * silent-unprovable failure mode: the run enumerates it, named, with its reason.
 *
 * The counts here are deliberately dumber than the producer they shadow. A
 * producer runs the full extraction (metrics, classification, dedup); the oracle
 * counts raw tree nodes off the same tree. The gap — a producer emitting fewer
 * than the oracle expects — is the *residual* the aggregate gate pins (§69 R1,
 * criterion 4). An oracle is an upper bound, not a promise of equality: e.g.
 * `countFileSymbols` counts `method_definition` nodes, which the file-symbols
 * producer folds into their class symbol rather than emitting, so a class with
 * methods has a positive residual by design. The baseline records what each
 * number is composed of, so a residual of mostly-non-candidates is not later
 * read as missing input.
 *
 * The `measured` half is the same unit counted *inside* the emitted fragments.
 * For a per-fragment producer both count and measured count fragments; for an
 * aggregate producer (one fragment per file) `count` still counts the units, so
 * `measured` must read them from the fragment's payload — comparing a unit count
 * against `fragments.length` would be a meaningless 1-against-1.
 */

import type { ReaderFile } from '../languages/readerFile.js';
import type { FileImportsFact } from '../facts/imports.js';
import type { QuerySiteCandidatesFact } from '../facts/sql.js';
import type { GoPackageBindingFact } from '../facts/packageBindings.js';
import type { CompletenessOracle, OracleShortfall, ParsedFile, SchemaDeclaration } from './types.js';
import type { ReactComponentScan } from '../facts/react.js';
import type { SchemaUsageCandidatesFact } from '../facts/schema.js';
import type { StyleDeclarationsFile } from '../facts/styles.js';
import { isFunctionNodeType } from '../languages/readers/functionConcerns.js';
import { countSqlKeywordOccurrences } from '../languages/readers/dynamicSqlCandidates.js';
import { getRawNode } from '../languages/tree-sitter/rawNode.js';
import type { ASTNode, LanguageAdapter } from '../languages/types.js';

/** A counted oracle: `count` returns the units one file should yield; `measured`
 *  reads the same unit back out of the emitted fragments.
 *
 * @param count The expected-unit counter, computed from the same input the
 *  processor walks.
 * @param measured Reads the same unit back out of the emitted fragments; defaults
 *  to the fragment-array length for one-fragment-per-unit producers.
 * @returns A counted completeness oracle pairing the two.
 */
export function countOracle(
  count: (file: ParsedFile) => number,
  measured: (fragments: readonly unknown[]) => number = (frags) => frags.length,
): CompletenessOracle {
  return { status: 'counted', count, measured };
}

/** A no-oracle: there is no statable count, and here is why. */
export function noOracle(reason: string): CompletenessOracle {
  return { status: 'none', reason };
}

/**
 * Compare a `counted` oracle against what its processor actually emitted for one
 * file. Returns the shortfall record when the emitted count fell below the
 * expected count, else `null`. The actual count is read through the oracle's own
 * `measured` so aggregate producers compare the unit inside their single
 * fragment, not the fragment array length. A `none` oracle never produces a
 * shortfall — its absence is enumerated by `noOracleProcessors`, not measured
 * here.
 *
 * @param oracle The completeness oracle to compare against (only `counted` ones).
 * @param file The parsed file whose emission is being checked.
 * @param fragments The fragments the file's processor actually emitted.
 * @param processorId The id of the processor being checked, recorded on a shortfall.
 * @returns A shortfall record when the emitted count fell below the expected
 *  count, otherwise `null`.
 */
export function oracleShortfall(
  oracle: CompletenessOracle,
  file: ParsedFile,
  fragments: readonly unknown[],
  processorId: string,
): OracleShortfall | null {
  if (oracle.status !== 'counted') return null;
  const expected = oracle.count(file);
  const actual = oracle.measured(fragments);
  return actual < expected ? { file: file.file, processor: processorId, expected, actual } : null;
}

/** Count nodes whose type is in `types` off the raw tree. The "dumb" half of the
 *  oracle pair: a raw node-type count over the same AST the producer walks. */
/** Call expressions plus string literals (the adapter decides what a string
 *  literal is in each grammar). */
function countCallsAndStrings(file: ParsedFile): number {
  const astFile = file as ReaderFile;
  return astFile.adapter.findNodes(astFile.ast, {
    custom: (n) => n.type === 'call_expression' || astFile.adapter.isStringLiteral(n),
  }).length;
}

function countNodeTypes(types: readonly string[]): (file: ParsedFile) => number {
  return (file) => {
    const astFile = file as ReaderFile;
    return astFile.adapter.findNodes(astFile.ast, {
      custom: (n) => types.includes(n.type),
    }).length;
  };
}

// ── Counted oracles ───────────────────────────────────────────────────────────

/** file-symbols — count function-like, class, and interface declaration nodes
 *  off the tree. An upper bound: a method is a function-like node that rides on
 *  its class symbol, so a class with methods emits fewer symbols than the node
 *  count.
 *
 * @param file The parsed file to count over.
 * @returns The number of function-like, class, and interface declaration nodes.
 */
export function countFileSymbols(file: ParsedFile): number {
  const ast = (file as ReaderFile).ast;
  return (file as ReaderFile).adapter.findNodes(ast, {
    custom: (n) =>
      isFunctionNodeType(n.type) || n.type === 'class_declaration' || n.type === 'interface_declaration',
  }).length;
}

/** file-symbols (Go) — count the declarations that become symbols: every
 *  function and method declaration, and every struct or interface type spec.
 *  Closures (`func_literal`) are not symbols in Go and are not counted.
 *
 * @param file The parsed Go file to count over.
 * @returns The number of function, method, struct and interface declarations.
 */
export function countGoFileSymbols(file: ParsedFile): number {
  const ast = (file as ReaderFile).ast;
  return (file as ReaderFile).adapter.findNodes(ast, {
    custom: (n) => {
      if (n.type === 'function_declaration' || n.type === 'method_declaration') return true;
      if (n.type !== 'type_spec') return false;
      const kind = n.children?.find((c) => c.type === 'struct_type' || c.type === 'interface_type');
      return kind !== undefined;
    },
  }).length;
}

/**
 * file-symbols, measured in declarations: a class symbol counts itself plus
 * each method riding on it, so it compares with {@link countGoFileSymbols}.
 *
 * @param fragments The file-symbols fragments for one file.
 * @returns The declaration count.
 */
export function measuredFileSymbolDeclarations(fragments: readonly unknown[]): number {
  let n = 0;
  for (const f of fragments as readonly { kind: string; methods?: readonly unknown[] }[]) {
    n += 1 + (f.kind === 'class' ? (f.methods?.length ?? 0) : 0);
  }
  return n;
}

/** imports (TS/JS) — count `import_statement` nodes off the tree.
 *
 * @param file The parsed file to count over.
 * @returns The number of `import_statement` nodes.
 */
export function countImports(file: ParsedFile): number {
  const ast = (file as ReaderFile).ast;
  return (file as ReaderFile).adapter.findNodes(ast, {
    custom: (n) => n.type === 'import_statement',
  }).length;
}

/** export-form (TS/JS) — count `export_statement` nodes off the tree.
 *
 * @param file The parsed file to count over.
 * @returns The number of `export_statement` nodes.
 */
export function countExportForm(file: ParsedFile): number {
  const ast = (file as ReaderFile).ast;
  return (file as ReaderFile).adapter.findNodes(ast, {
    custom: (n) => n.type === 'export_statement',
  }).length;
}

/** The declaration node types `collectExports` (receiverResolution.ts) treats as
 *  a declaration wrapped by `export`. Kept here (not imported) so the oracle is
 *  an independent count, not the producer's own `EXPORT_DECLARATION_TYPES`. */
const EXPORT_DECLARATION_TYPES = new Set([
  'class_declaration',
  'abstract_class_declaration',
  'function_declaration',
  'generator_function_declaration',
  'lexical_declaration',
  'variable_declaration',
  'interface_declaration',
  'enum_declaration',
  'type_alias_declaration',
]);

/** Iterate an AST subtree (inclusive) for nodes matching a predicate — the
 *  `collectNodes` walk the producer uses, re-declared so the oracle does not
 *  share the producer's traversal. */
function walkMatching(root: ASTNode, adapter: LanguageAdapter, pred: (n: ASTNode) => boolean): ASTNode[] {
  const out: ASTNode[] = [];
  const walk = (n: ASTNode): void => {
    if (pred(n)) out.push(n);
    for (const c of adapter.getChildren(n)) walk(c);
  };
  walk(root);
  return out;
}

/**
 * The exported non-function values `extractExportedValues` should report,
 * counted from the other direction: every `variable_declarator` of a top-level
 * `const`/`let`/`var` that binds a plain identifier to a non-function value,
 * counted once when its declaration is wrapped by `export`, or when its name is
 * listed un-aliased in a local `export { … }` clause.
 *
 * @param file The parsed file to count over.
 * @returns The number of distinct exported value names.
 */
export function countExportedValues(file: ParsedFile): number {
  const root = getRawNode((file as ReaderFile).ast.root);
  const listed = new Set<string>();
  for (const stmt of root.namedChildren) {
    if (stmt.type !== 'export_statement' || stmt.childForFieldName('source')) continue;
    for (const spec of stmt.descendantsOfType('export_specifier')) {
      const local = spec?.childForFieldName('name');
      const alias = spec?.childForFieldName('alias');
      if (local && (!alias || alias.text === local.text)) listed.add(local.text);
    }
  }
  const names = new Set<string>();
  for (const declarator of root.descendantsOfType('variable_declarator')) {
    const name = declarator?.childForFieldName('name');
    if (name?.type !== 'identifier') continue;
    const value = declarator.childForFieldName('value');
    if (value && (isFunctionNodeType(value.type) || value.type === 'function')) continue;
    const declaration = declarator.parent;
    const owner = declaration?.parent;
    if (!declaration || !owner) continue;
    const wrapped = owner.type === 'export_statement' && owner.parent?.type === 'program';
    const topLevel = owner.type === 'program';
    if (wrapped || (topLevel && listed.has(name.text))) names.add(name.text);
  }
  return names.size;
}

/** Strip surrounding quotes from a string-literal node text. */
function unquoteText(text: string): string {
  if (text.length >= 2 && (text[0] === '"' || text[0] === "'" || text[0] === '`')) {
    return text.slice(1, -1);
  }
  return text;
}

/** export-symbols — count the exported names the producer emits, mirroring
 *  `collectExports` (one fragment per named / default / star-reexported name).
 *  A raw `export_statement` count is neither an upper nor a lower bound here: it
 *  under-counts multi-name `export { a, b, c }` (one statement, three names) and
 *  over-counts the empty `export {}` (one statement, zero names). So this counts
 *  the same units the producer does: named `export_specifier`s carrying a leading
 *  identifier, one declaration-wrapped name, one default identifier, and the
 *  `export * from '…'` star re-export.
 *
 * @param file The parsed file to count over.
 * @returns The number of exported names `collectExports` would emit.
 */
export function countExportSymbols(file: ParsedFile): number {
  const astFile = file as ReaderFile;
  const { ast, adapter, source } = astFile;
  let n = 0;
  const stmts = adapter.findNodes(ast, { custom: (x) => x.type === 'export_statement' });

  for (const stmt of stmts) {
    const children = adapter.getChildren(stmt);
    const isDefault = children.some(
      (c) => c.type === 'default' || adapter.getNodeText(c, source) === 'default',
    );
    const sourceChild = children.find(
      (c) => c.type === 'string' || c.type === 'string_fragment' || c.type === 'template_string',
    );
    const src = sourceChild ? unquoteText(adapter.getNodeText(sourceChild, source)) : undefined;

    // Named export specifiers — one per specifier that names an identifier.
    for (const spec of walkMatching(stmt, adapter, (x) => x.type === 'export_specifier')) {
      const id = walkMatching(spec, adapter, (x) => x.type === 'identifier' || x.type === 'property_identifier')[0];
      if (id) n++;
    }

    // A declaration wrapped by export (its name counts once; then no default/star).
    const decl = children.find((c) => EXPORT_DECLARATION_TYPES.has(c.type));
    if (decl) {
      if (adapter.getNodeName(decl)) n++;
      continue;
    }

    // `export default <identifier>` (no declaration).
    if (isDefault) {
      const value = children.find((c) => c.type === 'identifier');
      if (value) n++;
    }

    // `export * from '…'`.
    const star = children.some((c) => adapter.getNodeText(c, source) === '*');
    if (star && src) n++;
  }

  return n;
}

/** function-index — count `function_declaration` + `arrow_function` nodes. A
 *  function declaration is emitted one-to-one; an arrow is emitted only when
 *  bound to a `variable_declarator`, so a bare callback arrow is a residual by
 *  design (the producer legitimately skips it). Class components and
 *  `memo`/`forwardRef` wrappers that are not a function/arrow are under-counted
 *  (a safe bound, never a false shortfall). */
export const countFunctionIndex = countNodeTypes(['function_declaration', 'arrow_function', 'method_declaration']);

/** string-literals — count `string` + `template_string` nodes; the producer
 *  emits one literal per node, so this is exact, not merely an upper bound. */
export const countStringLiterals = (file: ParsedFile): number => {
  const astFile = file as ReaderFile;
  return astFile.adapter.findNodes(astFile.ast, { custom: (n) => astFile.adapter.isStringLiteral(n) }).length;
};

/** cross-language-entities — count the entity-declaring node types the
 *  cross-language extractor projects: TS/JS function/method/arrow/interface, and
 *  Go function + type_spec. */
export const countCrossLanguageEntities = countNodeTypes([
  'function_declaration',
  'method_definition',
  'arrow_function',
  'interface_declaration',
  'type_spec',
]);

/** code-block — count the block nodes (functions, classes, control-flow) plus the
 *  fragment nodes (object literals, call expressions) the DRY extractor projects.
 *  Methods are emitted through both the function walk and the class walk, so the
 *  single node count under-counts them (safe); object literals outside a
 *  declarator/assignment value are a residual. */
export const countCodeBlocks = countNodeTypes([
  'function_declaration',
  'method_declaration', // Go
  'expression_switch_statement', // Go
  'type_switch_statement', // Go
  'select_statement', // Go
  'generator_function_declaration',
  'function_expression',
  'arrow_function',
  'method_definition',
  'class_declaration',
  'abstract_class_declaration',
  'if_statement',
  'for_statement',
  'for_in_statement',
  'while_statement',
  'do_statement',
  'switch_statement',
  'try_statement',
  'object',
  'call_expression',
]);

/** code-block (Lua) — count the function and control-flow nodes the Lua
 *  producer emits one block for; exact, not merely an upper bound. */
export const countLuaCodeBlocks = countNodeTypes([
  'function_declaration',
  'function_definition',
  'if_statement',
  'for_statement',
  'while_statement',
  'repeat_statement',
  'do_statement',
]);

/** file-imports — count the static import nodes (`import_statement` for TS/JS,
 *  `import_spec` for Go). The producer's `imports` array is a deduped set, so
 *  duplicate specifiers are a residual; re-exports and dynamic `import()` are
 *  under-counted (safe). */
export const countFileImports = countNodeTypes(['import_statement', 'import_spec']);

/** file-imports (Lua) — count `require` calls whose argument is a literal string,
 *  off the tree. The producer's `imports` array is a deduped set, so a module
 *  required twice is a residual; a computed `require(name)` is not counted.
 *
 * @param file The parsed Lua file whose tree is counted.
 * @returns The number of literal-string `require` calls in the file. */
export function countLuaRequires(file: ParsedFile): number {
  const astFile = file as ReaderFile;
  return astFile.adapter.findNodes(astFile.ast, {
    custom: (n) => {
      if (n.type !== 'function_call') return false;
      const raw = getRawNode(n);
      const name = raw.childForFieldName('name');
      const arg = raw.childForFieldName('arguments')?.namedChildren.find((c) => c.type !== 'comment');
      return name?.type === 'identifier' && name.text === 'require' && arg?.type === 'string' &&
        (arg.childForFieldName('content')?.text ?? '').length > 0;
    },
  }).length;
}

/** react-component — count `jsx_element` + `jsx_self_closing_element` nodes off
 *  the tree; the measured side sums each component's `jsxElementDetails` (one per
 *  JSX element occurrence, nested included), so the residual is JSX that sits
 *  outside a component. */
export const countJsxElements = countNodeTypes(['jsx_element', 'jsx_self_closing_element']);

/** batch-functions — count the function node types the batch walk recognizes; a
 *  function whose span holds no `.batch(`/`.transaction(` is a residual. */
export const countBatchFunctions = (file: ParsedFile): number => {
  const astFile = file as ReaderFile;
  return astFile.adapter.findNodes(astFile.ast, { custom: (n) => isFunctionNodeType(n.type) }).length;
};

/** imports (Go) — count `import_spec` nodes. */
export const countGoImports = countNodeTypes(['import_spec']);

/** Go function-signals — count Go `function_declaration` + `method_declaration` nodes. */
export const countGoFunctions = countNodeTypes(['function_declaration', 'method_declaration']);

/** Lua file-symbols — count Lua `function_declaration` + `function_definition`
 *  nodes: every function the chunk defines, named or anonymous, which is
 *  exactly the set the producer emits. */
export const countLuaFunctions = countNodeTypes(['function_declaration', 'function_definition']);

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
export function countGoPackageBindings(file: ParsedFile): number {
  const astFile = file as ReaderFile;
  if (astFile.adapter.name !== 'go') return 0;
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

/** schema-objects — count the ORM-builder *call sites* off the source text (a
 *  different feature than the producer emits: the producer emits one fact per
 *  `const <id> = <builder>('name', …)` *binding*, this counts every `<builder>(`
 *  *invocation*). A builder call not bound to a `const` (e.g.
 *  `export default pgTable(…)`, or a table returned from a helper) is a positive
 *  residual by design — the oracle upper-bounds the emitted bindings rather than
 *  re-running the producer's own `ORM_OBJECT_RE` (which would prove 1 = 1 and
 *  measure nothing). */
const ORM_BUILDER_CALL_RE = /\b(?:pgTable|mysqlTable|sqliteTable)\s*\(/g;

/**
 * Upper-bound oracle: count ORM-builder (`pgTable`/`mysqlTable`/`sqliteTable`)
 * call sites off the source text — a superset of the producer's emitted bindings.
 *
 * @param file The parsed file to count over.
 * @returns The number of ORM-builder call sites.
 */
export function countSchemaObjects(file: ParsedFile): number {
  return [...file.source.matchAll(ORM_BUILDER_CALL_RE)].length;
}

/** ddl-declarations — count the DDL *op-producing statements* off the source
 *  text — a different, coarser feature than the producer emits, but counting the
 *  same unit: one op per CREATE / DROP / ALTER-RENAME TABLE statement. The
 *  producer emits one op per CREATE (incl. the FTS5 `CREATE VIRTUAL TABLE`
 *  recovery), one per DROP target, and one per `ALTER TABLE … RENAME TO`; this
 *  counts those headers independently, so a change to `ddlMigrationOps` cannot
 *  silently propagate here. An `ALTER TABLE … ADD/DROP/ALTER COLUMN` /
 *  `ADD CONSTRAINT` header is a *column/constraint* change the producer records
 *  in `tableColumns`, not as an op — the oracle must NOT count it, or it measures
 *  a different population than the producer emits. (`RENAME TO` is the
 *  table-rename form; `RENAME COLUMN` is a column change and is excluded by the
 *  same `RENAME TO` guard.) */
const DDL_HEADER_RE =
  /\b(?:CREATE|DROP)\s+(?:VIRTUAL\s+)?TABLE\b|\bALTER\s+TABLE\b[^;]*?\bRENAME\s+TO\b/gi;

/**
 * Upper-bound oracle: count DDL op-producing statement headers (CREATE/DROP TABLE
 * and `ALTER TABLE … RENAME TO`) — a superset of the producer's emitted ops.
 *
 * @param file The parsed file to count over.
 * @returns The number of DDL op headers.
 */
export function countDdlOps(file: ParsedFile): number {
  return [...file.source.matchAll(DDL_HEADER_RE)].length;
}

/** style-declarations (css/scss) — count `declaration` nodes off the CSS AST.
 *  An upper bound, not exact: the producer projects only declarations inside a
 *  `rule_set` (skipping `@keyframes`/`@font-face`/`@page` declarations) and may
 *  expand a shorthand into several, so a declaration outside a rule_set is a
 *  positive residual.
 *
 * @param file The parsed file to count over.
 * @returns The number of `declaration` nodes off the CSS AST.
 */
export function countCssDeclarations(file: ParsedFile): number {
  const ast = (file as ReaderFile).ast;
  return (file as ReaderFile).adapter.findNodes(ast, {
    custom: (n) => n.type === 'declaration',
  }).length;
}

// ── Coarse upper-bound oracles (Spec 69 R1 correction) ───────────────────────
// These are the *over-counting* oracles the R1 correction demands for the
// producers originally marked `none` on a "no exact counter exists" judgement.
// The bar is not exactness but the upper bound: an oracle counts a dumber
// superset of the same input, the residual (expected − actual) is pinned by the
// aggregate gate, and a movement in `actual` is the regression signal — exactly
// how `batch-functions` (counts every function node against the ~0–21 functions
// that hold a `.batch(`) already works. A large residual is by design, not a
// defect; the per-kind `composition` note records what it is made of.

/** secret-candidates — count `string` + `template_string` nodes. Every candidate
 *  (a declarator / assignment / pair / call that carries a string in a
 *  credential position) holds ≥1 string literal, so the string-node count
 *  upper-bounds the candidate count. Residual = string literals outside a
 *  credential position (the majority of a file's strings). */
export const countSecretCandidates = countStringLiterals;

/** security-candidates — count `call_expression` + `template_string` nodes.
 *  Every candidate is either a call (command-injection / dynamic-require) or a
 *  sink-reaching template (unescaped-html), so this upper-bounds the candidate
 *  count. Residual = the large majority of calls/templates that are not
 *  security-relevant. */
export const countSecurityCandidates = countNodeTypes(['call_expression', 'template_string']);

/** data-access-calls — count `call_expression` + `template_string` nodes. Every
 *  resolved DB call is a call (or a tagged-template call), so this upper-bounds
 *  the resolved-call count. Residual = non-DB calls/templates (the bulk of a
 *  file's call sites). */
export const countDataAccessCalls = countNodeTypes(['call_expression', 'template_string']);

/** loop-queries — count loop nodes. The producer emits one candidate per loop
 *  whose body issues a DB call; this counts every loop. Residual = loops whose
 *  body holds no DB call. */
export const countLoopQueries = countNodeTypes([
  'for_statement',
  'for_in_statement',
  'while_statement',
  'do_statement',
]);

const GO_DYNAMIC_SQL_CALL_RE = /\b(?:Query|QueryRow|Exec)(?:Context)?\s*\(/g;

/**
 * dynamic-sql (Go) — count database/sql-style query calls (`Query`,
 * `QueryRow`, `Exec`, each optionally `…Context`): every Go candidate is one.
 *
 * @param file The parsed Go file to count over.
 * @returns The number of query call sites, an upper bound on candidates.
 */
export function countGoDynamicSql(file: ParsedFile): number {
  return (file.source.match(GO_DYNAMIC_SQL_CALL_RE) || []).length;
}

/** dynamic-sql — count `query(` / `execute(` call sites off the source text, a
 *  different, coarser feature than the producer's `DANGEROUS_SQL_PATTERNS`
 *  (which match only the dangerous `${…}` / `+` template/concat forms). Every
 *  dangerous candidate is a `query(`/`execute(` call, so this upper-bounds the
 *  candidate count. Residual = safe/parameterized query/execute calls. */
const DYNAMIC_SQL_CALL_RE = /\b(?:query|execute)\s*\(/g;

/**
 * Upper-bound oracle: count `query(`/`execute(` call sites off the source text —
 * a superset of the producer's dangerous-SQL candidates.
 *
 * @param file The parsed file to count over.
 * @returns The number of dynamic-SQL call sites.
 */
export function countDynamicSql(file: ParsedFile): number {
  return [...file.source.matchAll(DYNAMIC_SQL_CALL_RE)].length;
}

/** query-sites — count every member-call site (`.name(`) plus every SQL keyword
 *  occurrence in the raw source: two coarse, independent supersets of the
 *  producer's three-component located scan (eager DB-method calls, `.exec`-with-
 *  SQL, and standalone SQL keywords in call-body-stripped text). Every query site
 *  is a member call or a SQL keyword, so this upper-bounds the site count.
 *  Residual = non-DB member calls + SQL keywords inside recognized call bodies
 *  (which the producer strips) + the DB-context gate the producer applies. */
const ALL_MEMBER_CALLS_RE = /\.\w+\s*\(/g;

/**
 * Upper-bound oracle: count member-call sites plus SQL keyword occurrences — two
 * coarse supersets of the producer's located query-site scan.
 *
 * @param file The parsed file to count over.
 * @returns The member-call count plus the SQL-keyword occurrence count.
 */
export function countQuerySites(file: ParsedFile): number {
  const calls = (file.source.match(ALL_MEMBER_CALLS_RE) || []).length;
  return calls + countSqlKeywordOccurrences(file.source);
}

/** schema-usage — count `call_expression` + `string` + `template_string` nodes.
 *  Every table reference is carried in a string literal, a tagged template, or a
 *  call, so this upper-bounds the reference count. Residual = strings/calls/
 *  templates that name no table reference (the bulk of the file). */
export const countSchemaUsage = countCallsAndStrings;

// ── Measured helpers (aggregate producers) ────────────────────────────────────
// A producer that emits at most one fragment per file must compare the count of
// the units *inside* that fragment, not the fragment array length (which is 0 or
// 1 and proves nothing). Each helper reads the emitted payload back into the same
// unit its count function counted.

/** ddl-declarations — the DDL op count inside the (single) declaration fragment. */
export function measuredDdlOps(fragments: readonly unknown[]): number {
  return (fragments as SchemaDeclaration[]).reduce((n, f) => n + f.ops.length, 0);
}

/** style-declarations css/scss — the declaration count inside the fragment. */
export function measuredStyleDeclarations(fragments: readonly unknown[]): number {
  return (fragments as StyleDeclarationsFile[]).reduce((n, f) => n + f.declarations.length, 0);
}

/** react-component — the JSX element count across the file's components.
 *
 * @param fragments The emitted react-component fragments for one file.
 * @returns The total JSX element count summed across every component.
 */
export function measuredJsxElements(fragments: readonly unknown[]): number {
  return (fragments as ReactComponentScan[]).reduce(
    (n, f) => n + f.components.reduce((m, c) => m + (c.jsxElementDetails?.length ?? 0), 0),
    0,
  );
}

/** file-imports — the import specifier count inside the fragment. */
export function measuredFileImports(fragments: readonly unknown[]): number {
  return (fragments as FileImportsFact[]).reduce((n, f) => n + f.imports.length, 0);
}

/** go-package-bindings — the package-scope binding count inside the (single)
 *  fragment. */
export function measuredGoPackageBindings(fragments: readonly unknown[]): number {
  return (fragments as GoPackageBindingFact[]).reduce((n, f) => n + f.bindings.length, 0);
}

/** query-site-candidates — the located-site count across the file's candidate
 *  fragments. The producer emits one fragment per TS-family file carrying the
 *  `sites` array, so this sums the site count inside it (the same unit
 *  `countQuerySites` upper-bounds), not the fragment count. */
export function measuredQuerySites(fragments: readonly unknown[]): number {
  return (fragments as QuerySiteCandidatesFact[]).reduce((n, f) => n + f.sites.length, 0);
}

/** schema-usage-candidates — the candidate count across the file's candidate
 *  fragments. One fragment per TS-family file carries the seven candidate arrays
 *  (`ormRefs`, `ormObjectRefs`, `ormRelations`, `queryBuilderRefs`, `collectionAdapterRefs`, `tagged`, `dbCalls`);
 *  this sums their lengths (the unit `countSchemaUsage` upper-bounds), not the
 *  fragment count.
 * @param fragments - The schema-usage-candidates fragments to sum candidate counts across.
 * @returns The total candidate count across all fragments. */
export function measuredSchemaUsageCandidates(fragments: readonly unknown[]): number {
  return (fragments as SchemaUsageCandidatesFact[]).reduce(
    (n, f) =>
      n +
      f.ormRefs.length +
      f.ormObjectRefs.length +
      f.ormRelations.length +
      f.queryBuilderRefs.length +
      f.collectionAdapterRefs.length +
      f.tagged.length +
      f.dbCalls.length,
    0,
  );
}
