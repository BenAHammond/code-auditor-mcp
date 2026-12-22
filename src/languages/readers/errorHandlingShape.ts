/**
 * The error-handling shape of a function body: what its try/catch or Go
 * `if err != nil` blocks do with the error. Read once per function by the
 * function-index reader (FunctionIndexFact.errorHandlingShape) and by
 * convention mining.
 */

import type { Node as TreeSitterNode } from 'web-tree-sitter';
import { getParser, isInitialized } from '../tree-sitter/parser.js';

/**
 * Detect the error-handling shape used in a function body.
 *
 * Returns null when the body has no error handling (function excluded from the
 * corpus for mode computation), or when it exhibits *more than one* distinct
 * shape — a multi-shape body cleanly exemplifies no single convention and must
 * not bias the dominant-shape histogram either way.
 *
 * Detection is structural (tree-sitter AST), not a first-match regex over raw
 * text:
 *   - `try-catch`     — a `catch_clause` (a real try/catch, not `try`/`finally`)
 *   - `promise-catch` — a `.catch(...)` call
 *   - `if-err`        — an `if` whose condition is a bare error-presence check
 *                       (`if (err)`, `if (!err)`, `if (err != null)`), not type
 *                       narrowing (`err instanceof Error`) or member access
 *
 * A string/comment containing `try {` or `if (err)` no longer registers, and a
 * body that mixes two shapes is no longer collapsed to whichever the regex
 * happened to see first.
 * Go has no try/catch; its shapes are what an `if err != nil { … }` does with
 * the error (see `detectGoErrorHandlingShape`).
 * @param body The function body source (may be null/undefined).
 * @param language The body's language: `go`, or anything else for TypeScript/JavaScript.
 * @returns The detected error-handling shape, or null when none is present.
 */
export function detectErrorHandlingShape(body: string | undefined | null, language = 'typescript'): string | null {
  if (!body) return null;
  const ownReader = ERROR_SHAPE_READERS[language];
  if (ownReader) return ownReader(body);

  // AST-level detection requires the tree-sitter runtime. In a pure-DB context
  // where it is not yet initialised we cannot honestly classify the body, so
  // return null rather than fall back to a text proxy.
  return withParsedBody('typescript', `async function __ca() ${body}`, tsErrorHandlingShape);
}

/** Parse `source` with the grammar for `lang`, hand the root to `read`, and
 *  free the tree: web-tree-sitter trees live in the WASM heap, which garbage
 *  collection never reclaims, and this runs once per function body. Null when
 *  the runtime is not initialised or the parse fails. */
function withParsedBody<T>(lang: 'typescript' | 'go', source: string, read: (root: TreeSitterNode) => T | null): T | null {
  if (!isInitialized()) return null;
  let tree: ReturnType<ReturnType<typeof getParser>['parse']> | undefined;
  try {
    tree = getParser(lang).parse(source);
    return tree ? read(tree.rootNode) : null;
  } catch {
    return null;
  } finally {
    tree?.delete();
  }
}

/** The TypeScript error-handling shape of a parsed body (see detectErrorHandlingShape). */
function tsErrorHandlingShape(root: TreeSitterNode): string | null {
  const shapes = new Set<string>();

  const walk = (node: TreeSitterNode): void => {
    switch (node.type) {
      case 'catch_clause':
        shapes.add('try-catch');
        break;
      case 'call_expression': {
        const callee = node.childForFieldName?.('function') ?? null;
        if (callee?.type === 'member_expression' && memberPropertyName(callee) === 'catch') {
          shapes.add('promise-catch');
        }
        break;
      }
      case 'if_statement': {
        if (conditionReferencesError(node)) shapes.add('if-err');
        break;
      }
    }
    for (const child of node.namedChildren) walk(child);
  };

  walk(root);

  if (shapes.size !== 1) return null; // no error handling, or ambiguous (multi-shape)
  return shapes.values().next().value ?? null;
}

/**
 * The Go error-handling shape of a function body: what each `if err != nil { … }`
 * does with the error.
 *   - `propagate`   — returns it, unchanged (`return x, err`) or wrapped so
 *                     errors.Is/As still see it (`fmt.Errorf("…%w…", err)`,
 *                     `errors.Wrap/Wrapf/WithMessage(f)(err, …)`). Both are
 *                     idiomatic Go; neither is a deviation from the other.
 *   - `opaque-wrap` — returns a new error that formats it without `%w`
 *                     (`fmt.Errorf("…%v…", err)`), which breaks errors.Is/As
 *   - `panic`       — panics with it
 * Null when the body checks no error, or mixes shapes (same rule as TS).
 */
function detectGoErrorHandlingShape(body: string): string | null {
  return withParsedBody('go', `package p\nfunc __ca() ${body}`, goErrorHandlingShape);
}

/** The Go error-handling shape of a parsed body (see detectGoErrorHandlingShape). */
function goErrorHandlingShape(root: TreeSitterNode): string | null {
  const shapes = new Set<string>();
  const walk = (node: TreeSitterNode): void => {
    if (node.type === 'if_statement') {
      const errName = goCheckedErrorName(node.childForFieldName?.('condition') ?? null);
      const consequence = node.childForFieldName?.('consequence') ?? null;
      if (errName && consequence) {
        const shape = goErrorBlockShape(consequence, errName);
        if (shape) shapes.add(shape);
      }
    }
    for (const child of node.namedChildren) walk(child);
  };
  walk(root);
  if (shapes.size !== 1) return null;
  return shapes.values().next().value ?? null;
}

/** `err != nil` (either side order) → `err`; anything else → null. */
function goCheckedErrorName(cond: TreeSitterNode | null): string | null {
  if (!cond || cond.type !== 'binary_expression') return null;
  if (cond.childForFieldName?.('operator')?.text !== '!=') return null;
  const left = cond.childForFieldName?.('left') ?? null;
  const right = cond.childForFieldName?.('right') ?? null;
  if (left?.type === 'identifier' && right?.type === 'nil') return left.text;
  if (right?.type === 'identifier' && left?.type === 'nil') return right.text;
  return null;
}

/** What an `if err != nil` block does with `err` (its first such statement). */
function goErrorBlockShape(block: TreeSitterNode, errName: string): string | null {
  // tree-sitter-go wraps a block's statements in a `statement_list`.
  const statements = block.namedChildren.flatMap((c) => (c.type === 'statement_list' ? c.namedChildren : [c]));
  for (const stmt of statements) {
    if (stmt.type === 'return_statement') {
      const values = stmt.namedChildren.flatMap((c) => (c.type === 'expression_list' ? c.namedChildren : [c]));
      if (values.some((v) => isGoWrapCall(v, errName))) return 'propagate';
      if (values.some((v) => v.type === 'identifier' && v.text === errName)) return 'propagate';
      if (values.some((v) => isGoOpaqueWrap(v, errName))) return 'opaque-wrap';
      continue;
    }
    if (stmt.type === 'expression_statement') {
      const call = stmt.namedChildren[0];
      if (call?.type === 'call_expression' && call.childForFieldName?.('function')?.text === 'panic') return 'panic';
    }
  }
  return null;
}

/** `fmt.Errorf("…%w…", err)` or `errors.Wrap|Wrapf|WithMessage|WithMessagef(err, …)`. */
function isGoWrapCall(node: TreeSitterNode, errName: string): boolean {
  if (node.type !== 'call_expression') return false;
  const callee = node.childForFieldName?.('function')?.text ?? '';
  const args = node.childForFieldName?.('arguments')?.namedChildren ?? [];
  if (callee === 'fmt.Errorf') {
    return args.some((a) => /%w/.test(a.text)) && args.some((a) => a.type === 'identifier' && a.text === errName);
  }
  if (/^errors\.(Wrap|Wrapf|WithMessage|WithMessagef)$/.test(callee)) {
    return args[0]?.type === 'identifier' && args[0].text === errName;
  }
  return false;
}

/** `fmt.Errorf("…%v…", err)` (or `err.Error()`): the error formatted into a new
 *  one without `%w`, so callers can no longer match it. */
function isGoOpaqueWrap(node: TreeSitterNode, errName: string): boolean {
  if (node.type !== 'call_expression' || node.childForFieldName?.('function')?.text !== 'fmt.Errorf') return false;
  const args = node.childForFieldName?.('arguments')?.namedChildren ?? [];
  const passesErr = args.some((a) => (a.type === 'identifier' && a.text === errName) || a.text === `${errName}.Error()`);
  return passesErr && !args.some((a) => /%w/.test(a.text));
}

/** The `property` field of a `member_expression` (`a.catch` → `catch`). */
function memberPropertyName(node: TreeSitterNode): string | null {
  const prop = node.childForFieldName?.('property') ?? null;
  return prop?.text ?? null;
}

/** Whether an `if_statement`'s condition is a bare error-presence check.
 *
 *  Recognises `if (err)`, `if (!err)`, and nil comparisons `if (err != null)` /
 *  `if (err === undefined)`. Type narrowing (`err instanceof Error`), member
 *  access (`err.message`), and near-miss identifiers (`errorMessage`) are NOT
 *  presence checks and must not register as `if-err`.
 */
function conditionReferencesError(ifNode: TreeSitterNode): boolean {
  const cond = ifNode.childForFieldName?.('condition') ?? null;
  if (!cond) return false;
  return isErrorPresenceCheck(cond);
}

/** `err` or `error`, the only identifiers we treat as an error value. */
function isErrorIdentifier(n: TreeSitterNode | null): boolean {
  return n?.type === 'identifier' && (n.text === 'err' || n.text === 'error');
}

/** A `null` literal or `undefined` identifier — the "nothing" side of a check. */
function isNilNode(n: TreeSitterNode | null): boolean {
  if (!n) return false;
  return n.type === 'null' || (n.type === 'identifier' && n.text === 'undefined');
}

/** Strip `parenthesized_expression` down to the expression it wraps. */
function unwrapParens(n: TreeSitterNode): TreeSitterNode {
  while (n.type === 'parenthesized_expression') {
    const inner = n.namedChildren[0];
    if (!inner) break;
    n = inner;
  }
  return n;
}

/** Whether the (already-unwrapped) condition node is an error-presence check. */
function isErrorPresenceCheck(n: TreeSitterNode): boolean {
  n = unwrapParens(n);

  // `if (err)` / `if (error)`
  if (isErrorIdentifier(n)) return true;

  // `if (!err)` / `if (!error)`
  if (n.type === 'unary_expression') {
    const op = n.childForFieldName?.('operator') ?? null;
    if (op?.text !== '!') return false;
    const arg = n.childForFieldName?.('argument') ?? null;
    return arg ? isErrorPresenceCheck(arg) : false;
  }

  // `if (err != null)` / `if (err === undefined)` — a nil comparison. Excludes
  // `err instanceof Error` (type narrowing) and `err.code === 'X'` (member access).
  if (n.type === 'binary_expression') {
    const op = n.childForFieldName?.('operator') ?? null;
    const opText = op?.text;
    if (opText !== '==' && opText !== '!=' && opText !== '===' && opText !== '!==') {
      return false;
    }
    const left = n.childForFieldName?.('left') ?? null;
    const right = n.childForFieldName?.('right') ?? null;
    return (isErrorIdentifier(left) && isNilNode(right)) ||
           (isErrorIdentifier(right) && isNilNode(left));
  }

  return false;
}

/** Languages that read a body's error-handling shape their own way; any other is parsed as TypeScript. */
const ERROR_SHAPE_READERS: Readonly<Record<string, typeof detectGoErrorHandlingShape>> = { go: detectGoErrorHandlingShape };
