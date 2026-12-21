/**
 * Plain facts about string literals and batch-processing functions, as each language's reader projects them; the duplication and data-access rules read them.
 */

/**
 * One string or template-string literal, the serializable projection of its
 * node: the raw source text (`getNodeText` — quotes/backticks included, so the
 * grouping key matches the legacy `checkDuplicateStrings` exactly) plus the
 * 1-based start position. The `duplicate-string-literal` rule groups by
 * `(file, value)`.
 *
 * `enclosingFunction` is the enclosing identity label
 * (`functionIdentityLabel(findEnclosingFunctionIdentity(...))`) the producer
 * computes where the AST still lived; `hardcoded-connection` uses it for its
 * symbol. Top-level literals carry `'top-level'`.
 *
 * `isDeclarationMetadata` is true when the literal annotates a declaration
 * rather than being a value the code computes with: the direct value of a
 * JSX/TSX attribute (`fill="var(--fleece)"`) or a Go struct field tag
 * (`json:"id,omitempty"`). The producer computes it from the node's parent
 * (`jsx_attribute`, or the `tag` of a `field_declaration`) where the AST still
 * lives; `duplicate-string-literal` skips those — the same attribute or tag on
 * many elements or fields is not one value with many homes. A string inside a
 * JSX *expression* container (`fill={"var(--fleece)"}`) is a code literal and
 * keeps `isDeclarationMetadata: false`.
 *
 * `isAssertedExpectation` is true when the literal is the expected value of a
 * test assertion (`expect(x).toBe("…")`, `assert.equal(x, "…")`,
 * `assertTrue(ws.some((w) => w.includes("…")))`) — computed by
 * `isAssertedExpectation` where the AST still lives. `duplicate-string-literal`
 * skips those: seven assertions of the same expected text are seven independent
 * claims, not one value with seven homes.
 *
 * `content` is set by the `lua` producer only: the text between the literal's
 * delimiters, which the Lua arm of `duplicate-string-literal` groups on (so
 * `"x"`, `'x'` and `[[x]]` are one literal). TS literals leave it absent and
 * keep grouping on the quoted `value`.
 */
export type StringLiteralFact = {
  file: string;
  value: string;
  content?: string;
  line: number;
  column: number;
  enclosingFunction: string;
  isDeclarationMetadata: boolean;
  isAssertedExpectation: boolean;
  /** A printf template its own call fills (`fmt.Errorf("load: %w", err)`):
   *  the call shape of a wrap or log line, not a duplicated value. */
  isFormatTemplate: boolean;
  /** At a position this language's reference duplicate-literal linter does
   *  not count (a Go call argument or `+` operand, per goconst). */
  isUncountedPosition: boolean;
};

/**
 * One function whose full source span contains `.batch(` (a Cloudflare D1 /
 * SQLite transaction-batching commit). The per-file `batch-functions` producer
 * walks function nodes and projects only the location span; `multi-table-write`
 * checks whether a writer's line falls inside one of these spans to skip the
 * transaction-boundary flag — the legacy `enclosingFunctionBatches` re-parse
 * (`readFileSync` + `parseFile` + ancestor walk) re-homed as a fact. A function
 * is emitted only when its full node range contains `.batch(` (the legacy test),
 * so containment here is `startLine <= writeLine <= endLine`.
 */
export type BatchFunctionFact = {
  file: string;
  startLine: number;
  endLine: number;
};
