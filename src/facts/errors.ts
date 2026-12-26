/**
 * Plain facts about how functions bind, check, return and discard errors, as each language's reader projects them.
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
   *  for a package-qualified call, the bare name for a same-package call; a
   *  method call is not recorded (its receiver's type is unknown here).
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
  /** `callee` is `pkg/path.Func`, or errcheck's method symbol
   *  (`(*encoding/json.Decoder).Decode`) with `shown` as the call site reads
   *  (`json.NewDecoder(…).Decode`). */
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
