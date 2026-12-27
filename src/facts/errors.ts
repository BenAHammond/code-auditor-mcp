/**
 * Plain facts about how functions bind, check, return and discard errors, as each language's reader projects them.
 */

/**
 * One Go function's error-binding positions, as the `error-bindings` producer
 * projects them (§9). The serializable projection of the Go binary's
 * `functionDropsError` inputs — the per-function source positions of every
 * `err` binding-from-a-call and every "checking" use, plus the named-return
 * signal the bare-`return` arm needs. The `error-handling` rule re-applies the
 * position-ordering verdict (an assign is dropped iff no check falls strictly
 * after it and before the next assign) over plain data.
 *
 * Positions are byte offsets (`ASTNode.range[0]`), so they carry the same total
 * order the Go binary's `token.Pos` byte offsets did. `line` is the `func`
 * keyword's 1-based line (`funcDecl.Pos().Line`). Test functions
 * (`Test`/`Benchmark`/`Example`/`Fuzz`) are excluded — the Go binary's walk
 * skips them. `hasNamedErr` is the `funcDeclHasNamedErr` result: the function
 * names an `err` result, so a bare `return` counts as a check.
 */
export type ErrorBindingsFact = {
  file: string;
  name: string;
  line: number;
  hasNamedErr: boolean;
  /** Each `err` bound from a call-bearing assignment (the byte offset where its
   *  statement ends), with the offset where the unconditional overwrite that
   *  ends that value completes, or null. */
  assigns: { at: number; killedAt: number | null }[];
  /** Byte offsets of every read of `err` (and of a bare return that
   *  propagates a named `err` result). */
  uses: number[];
  /** Each call whose last left-hand-side slot is the blank identifier
   *  (`data, _ := os.ReadFile(p)`, `_ = f()`). `callee` is `importpath.Name`
   *  for a package-qualified call, the bare name for a same-package call, or
   *  errcheck's method symbol for a method on a standard-library
   *  constructor's result (`(*encoding/json.Decoder).Decode`, with `shown` as
   *  the call site reads: `json.NewDecoder(…).Decode`). A method on a receiver
   *  held in a variable is not recorded (its type is unknown here).
   *  `results` is the left-hand side's length; `neverFails` marks a write that
   *  cannot fail (`fmt.Fprint*` into a local `bytes.Buffer`/`strings.Builder`).
   *  A discard under a golangci `//nolint` covering `errcheck` (the author's
   *  reviewed suppression) is not recorded. `local` marks a same-package
   *  callee (its result count comes from the package's declarations);
   *  `knownErrorResults` is a qualified callee's result count when its last
   *  result is `error`, from the language's standard-library table, else null.
   *  `kept` names the left-hand slots before the blank that are not themselves
   *  `_` (`parsed` in `parsed, _ := strconv.ParseInt(s, 10, 64)`): the values
   *  the code goes on to use from a call whose failure it dropped. Empty when
   *  every result is dropped (`_ = os.RemoveAll(dir)`, `_, _ = fmt.Fprintf(…)`),
   *  a call made only for its effect. `bare` marks a call written as a
   *  statement of its own (`os.Remove(p)`): every result, the error included,
   *  dropped without a `_`; its `results` is 0, as no slot was written. */
  discards: { callee: string; shown?: string; results: number; line: number; neverFails: boolean; local: boolean; knownErrorResults: number | null; kept: string[]; bare?: boolean }[];
};

/** One `return nil` that drops a checked error. */
export interface NilErrReturn {
  line: number;
  column: number;
  /** The error name the block checked. */
  err: string;
  /** The enclosing function's name, or `func literal`. */
  fn: string;
}

/** A catch that returns a default after I/O in its try, dropping the error. */
export interface DroppedError {
  /** The line of the default `return` (what an edit to the catch adds). */
  line: number;
  column: number;
  /** The returned default as written, e.g. `[]`. */
  value: string;
  /** The I/O construct in the try, e.g. `await` or `fs.readFile`. */
  io: string;
}
