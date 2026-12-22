/**
 * Plain facts about code shape that size and substitutability rules read:
 * declared types and their method scopes, function signals, switches. Each
 * language's reader produces them; no syntax tree crosses this boundary.
 */

/**
 * One Go type declaration (a named struct or a named interface), as the
 * `type-declarations` producer projects it (§9). The serializable projection of
 * the Go binary's `Struct`/`Interface` extracts — the name, 1-based start line,
 * and the member count the size rules threshold on:
 *
 *   - a struct's `fieldCount` is the *expanded* field-name count (a
 *     `GroupA, GroupB, GroupC int` field is three, an embedded `Embedded` field
 *     is one), matching the Go binary's `len(structType.Fields.List)` expansion;
 *   - an interface's `methodCount` is its named `method_elem` count — embedded
 *     types are not methods, matching the Go binary's `len(method.Names) > 0`
 *     filter.
 *
 * `struct-size` (fieldCount > 15) and the Go arm of `interface-size`
 * (methodCount > 10) read this fact. Anonymous struct/interface literals are
 * never `type_spec` nodes, so they are absent here (the Go binary likewise only
 * extracts named `*ast.TypeSpec` declarations).
 */
export type TypeDeclarationsFact =
  | {
      kind: 'struct'; file: string; name: string; line: number; fieldCount: number;
      /** Where the type's methods may be declared (Go: its package directory). */
      scope: string;
      /** Fields carrying a struct tag (`json:"id"`, `db:"id"`): part of a
       *  serialized contract whose shape the struct does not choose. */
      taggedFieldCount: number;
      /** The names of the untagged fields (embedded fields have none), in order. */
      untaggedFieldNames?: string[];
    }
  | { kind: 'interface'; file: string; name: string; line: number; methodCount: number }
  /** A method declaration, keyed to its receiver's type name and the scope
   *  that type's methods share (Go: the package directory), since a type's
   *  methods can sit in any file of that scope. */
  | { kind: 'method'; file: string; receiver: string; line: number; scope: string };

/**
 * One Go function/method's size + behaviour metrics, as the `function-signals`
 * producer projects it (§9). The serializable projection of the Go binary's
 * `Function` extract for the two rules that read it:
 *
 *   - `function-size` (complexity > 20 AND returnCount > 2 AND
 *     parameterCount > 6 — the Go binary's AND-combined size signal);
 *   - `liskov-substitution` (isMethod && aborts — a method whose body aborts
 *     (Go: a direct `panic()` call) instead of returning an error).
 *
 * `line` is the `func` keyword's 1-based line (`funcDecl.Pos().Line`).
 * `complexity` is the Go binary's `calculateComplexity`: base 1, +1 per
 * if/for/range/switch/type-switch and per case/default clause. `parameterCount`
 * is expanded (a `A, B, C int` declaration is three); `returnCount` is the
 * number of result entries (0 for none, 1 for a single result, N for a
 * parenthesised list). Test functions (`Test`/`Benchmark`/`Example`/`Fuzz`
 * prefix) are excluded — the Go binary's `ExtractFunctions` skips them.
 */
export type FunctionSignalFact = {
  file: string;
  name: string;
  line: number;
  isMethod: boolean;
  parameterCount: number;
  returnCount: number;
  complexity: number;
  /** The body aborts (Go: a direct `panic()`) where the language's
   *  convention is to return an error. */
  aborts: boolean;
};

/**
 * One Go `switch` / `type switch` statement's case-clause count, as the
 * `switches` producer projects it (§9). `caseCount` counts `case` and
 * `default` clauses alike (the Go binary's `countSwitchCases` / `countTypeSwitchCases`
 * iterate `Body.List`, where a `default:` is a `CaseClause` too). `line` is the
 * `switch` keyword's 1-based line (`node.Pos().Line`). `switch-size` flags a
 * count > 8.
 */
export type SwitchFact = {
  file: string;
  line: number;
  caseCount: number;
  kind: 'switch' | 'type-switch';
};
