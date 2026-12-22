/**
 * Plain facts about security- and secret-relevant sites: where untrusted data meets a sink, and string values that look like credentials. Each language's reader produces them.
 */

/**
 * One hardcoded-credential *candidate*: a string in a credential position, as
 * the `secret-candidates` producer extracts it from a variable/assignment/pair
 * or a call's sibling string arguments. The producer computes only what the AST
 * makes reachable — the name/key/args plus the enclosing node's start position
 * (the legacy analyzer anchored at the enclosing node, not the string). The
 * `isSecretName` / `looksLikeRealSecret` / `isCredentialSelector` classification
 * is the rule's: the producer never decides "is this a secret", it only projects
 * the positional context. A `call` candidate carries the *sibling* string-arg
 * values so the rule can re-run the selector/secret split the legacy
 * `checkCredentialCall` did.
 */
export type SecretCandidate =
  | {
      /** The credential position: a variable, an assignment, or an object pair. */
      position: 'declarator' | 'assignment' | 'pair';
      /** The credential name/key (`password`, `apiKey`, …). */
      name: string;
      /** The candidate value (quotes/backticks stripped). */
      value: string;
      file: string;
      line: number;
      column: number;
      /** The last line of the candidate's node (its value may sit below `line`). */
      endLine: number;
      /** A top-level, unexported binding whose every use writes it as an HTTP
       *  response body (`publishedValues.ts`): public data, not a credential. */
      published?: boolean;
    }
  | {
      position: 'call';
      /** The call's sibling string-argument values (selector + secret), in order. */
      args: readonly string[];
      /** Each string argument's position among all the call's arguments, parallel
       *  to `args` (`f('#pw', 1, 'x')` → [0, 2]). A selector gives credential
       *  context only to the argument directly after it. */
      argIndex?: readonly number[];
      file: string;
      line: number;
      column: number;
      /** The last line of the call (an argument may sit below `line`). */
      endLine: number;
    };

/**
 * One candidate for the three single-file security rules (`UniversalSecurity
 * Analyzer`), as the `security-candidates` producer extracts it. The producer
 * runs the structural half the legacy `analyzeAST` walk did — it identifies the
 * unsafe shell invocation, the computed require/import specifier, and the
 * sink-reaching unescaped HTML interpolation — and projects each onto a plain
 * tuple plus the enclosing node's start position. The rule owns the pure-text
 * classification (`isConfigPath`) and the finding
 * construction (message/resolution/severity).
 */
export type SecurityCandidate =
  | {
      /** A shell/process invocation whose command is built by interpolation or
       *  concatenation (the producer already resolved `unsafe`). */
      kind: 'command-injection';
      fnName: string;
      file: string;
      line: number;
      column: number;
      /** Go: the command is value-free given these sibling-file names
       *  (constants, results, parameters every call fills with constants);
       *  the rule settles them against the package. */
      siblingConstants?: string[];
      /** Go: a shell (`sh -c`) runs a script built from a value, rather than
       *  a program chosen by one. */
      shell?: boolean;
      /** Go: the source text of the value judged (the program, or the script). */
      value?: string;
    }
  | {
      /** A `require()`/`import()`/`createRequire(...)()` whose specifier is
       *  computed (not a literal); `argText` is the raw specifier source and
       *  `calleeText` the callee's raw text (`require`/`import`/`createRequire(…)`),
       *  which the resolution's `symbols` names. */
      kind: 'dynamic-require';
      argText: string;
      calleeText: string;
      file: string;
      line: number;
      column: number;
    }
  | {
      /** A template substitution that reaches an HTML sink unescaped; `prop` is
       *  the member-access property interpolated. */
      kind: 'unescaped-html';
      prop: string;
      file: string;
      line: number;
      column: number;
      /** For a template another file's sink reaches: that sink's `file:line`. */
      via?: string;
      /** `prop` is a node's decoded text (`nodeValue`, `textContent`, `innerText`)
       *  read straight into the sink: decoding undoes any escaping done before. */
      decoded?: true;
    }
  | {
      /** A sink-reaching call whose callee this file does not define (an import):
       *  the sink flow stops here, so the rule joins it to the callee's module. */
      kind: 'html-sink-call';
      /** The callee's local name. */
      callee: string;
      /** The calling file's language, as the function index names it (call resolution is per language). */
      language: string;
      /** Per argument, whether it is safe (escaped, a literal, or a name its
       *  scope assigns from an escape call). */
      argSafe: boolean[];
      file: string;
      line: number;
      column: number;
    }
  | {
      /** A substitution in a template an exported function returns: unescaped
       *  HTML for any file whose sink calls the function. `param` is set when the
       *  substitution is that function's parameter, so the caller's argument
       *  decides; otherwise it is unescaped whatever the caller passes. */
      kind: 'html-export-template';
      /** The exported function's declared name. */
      fn: string;
      /** The interpolated member property or parameter name. */
      prop: string;
      param?: number;
      file: string;
      line: number;
      column: number;
    };

/** The process invocation a command-injection message describes. */
export interface CommandInjectionSite {
  readonly fnName: string;
  /** A shell runs a script built from the value, rather than a program
   *  chosen by it. */
  readonly shell?: boolean;
  /** The source text of the value. */
  readonly value?: string;
  /** Where tracing the value stopped: a parameter of `fn` that a call
   *  passes a value not traced to a literal. */
  readonly untraced?: {
    readonly fn: string;
    readonly param?: string;
    readonly call?: { readonly file: string; readonly line: number; readonly arg: string };
  };
}
