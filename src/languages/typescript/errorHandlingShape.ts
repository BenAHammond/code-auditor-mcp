/**
 * The TypeScript / JavaScript error-handling shape of a parsed function body.
 * Read through readers/errorHandlingShape.ts, which parses the body.
 */
import { walkEach } from '../astWalk.js';
import type { Node as TreeSitterNode } from 'web-tree-sitter';
import { withParsedSnippet } from '../tree-sitter/parseSnippet.js';

/**
 * The TypeScript error-handling shape of a parsed body (see readers/errorHandlingShape.ts).
 * @param root - The root of the body parsed as an async function.
 * @returns `try-catch`, `promise-catch` or `if-err`; null when the body handles no error or mixes shapes.
 */
export function tsErrorHandlingShape(root: TreeSitterNode): string | null {
  const shapes = new Set<string>();

  walkEach<TreeSitterNode>(root, (x) => x.namedChildren, (node) => {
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
  });

  if (shapes.size !== 1) return null; // no error handling, or ambiguous (multi-shape)
  return shapes.values().next().value ?? null;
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

/**
 * The error-handling shape of a stored function body: the body wrapped in a
 * function so it parses, then read by tsErrorHandlingShape.
 *
 * @param body - The function's body text.
 * @returns The shape, or null when the body has no error handling or does not parse.
 */
export function tsBodyErrorHandlingShape(body: string): string | null {
  return withParsedSnippet('typescript', `async function __ca() ${body}`, tsErrorHandlingShape);
}
