/**
 * Branches that return a literal for a literal input (`if (n === 7) return 99`):
 * the shape of a test special-cased into the code. fixtureLine says whether a
 * test line holds both literals.
 */
import { walkASTNodesWithState } from '../astWalk.js';
import type { ASTNode } from '../types.js';
import type { FixtureLiteral, SpecialCase } from '../../facts/shortcuts.js';
import { GO_SPECIAL_CASE_SYNTAX } from '../go/specialCaseSyntax.js';
import { TS_SPECIAL_CASE_SYNTAX } from '../typescript/specialCaseSyntax.js';

export type { FixtureLiteral, SpecialCase } from '../../facts/shortcuts.js';



const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);
const TRIVIAL_NUMBERS = new Set([0, 1, -1]);

/** What the special-case walk asks of a language's syntax. */
export interface SpecialCaseSyntax {
  /** A function's parameter list, or undefined for any other node. */
  parametersOf(n: ASTNode): ASTNode | undefined;
  /** An `if`'s condition and the branch it guards; null for any other node. */
  ifParts(n: ASTNode): { condition: ASTNode | undefined; consequence: ASTNode | undefined } | null;
  /** Which literal a node is: a string, an interpolating template, a number, or none. */
  literalKind(n: ASTNode): 'string' | 'template' | 'number' | null;
  /** The two operands of an equality comparison (`x === A`, Go `x == A`), through parentheses; null otherwise. */
  equalityOperands(condition: ASTNode | undefined, text: (n: ASTNode) => string): [ASTNode | undefined, ASTNode | undefined] | null;
  /** The single `return` a branch holds, or undefined. */
  soleReturn(consequence: ASTNode | undefined): ASTNode | undefined;
  /** The value a `return` returns (Go: its first non-nil result). */
  returnedValue(ret: ASTNode): ASTNode | undefined;
}

/** Each language's syntax; a language with none of its own is read as TypeScript. */
const SYNTAX: Readonly<Record<string, SpecialCaseSyntax>> = { go: GO_SPECIAL_CASE_SYNTAX };

/** The literal a node is, when it is a non-trivial string or number. */
function literal(n: ASTNode | undefined, source: string, syntax: SpecialCaseSyntax): FixtureLiteral | undefined {
  if (!n) return undefined;
  const text = textOf(source, n);
  const kind = syntax.literalKind(n);
  if (kind === 'string' || kind === 'template') {
    if (kind === 'template' && text.includes('${')) return undefined;
    const value = text.slice(1, -1);
    return value.length >= 3 ? { text, kind: 'string', value } : undefined;
  }
  if (kind === 'number') {
    const num = Number(text.replace(/_/g, ''));
    if (!Number.isFinite(num) || TRIVIAL_NUMBERS.has(num)) return undefined;
    return { text, kind: 'number', value: String(num) };
  }
  return undefined;
}

/**
 * Every `if (x === A) return B` with non-trivial literals in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @returns The special cases, in source order.
 */
export function findSpecialCases(root: ASTNode, source: string, language: string): SpecialCase[] {
  const syntax = SYNTAX[language] ?? TS_SPECIAL_CASE_SYNTAX;
  const text = (n: ASTNode): string => textOf(source, n);
  const out: SpecialCase[] = [];
  // The enclosing functions' parameter lists, carried down the walk (not a
  // shared push/pop stack): iterative, so a deep tree cannot overflow it.
  walkASTNodesWithState<readonly string[]>(root, [], (n, outer) => {
    const params = syntax.parametersOf(n);
    const signatures = params ? [...outer, textOf(source, params)] : outer;
    const parts = syntax.ifParts(n);
    if (parts) {
      const operands = syntax.equalityOperands(parts.condition, text);
      const compared = operands ? literal(operands[1], source, syntax) ?? literal(operands[0], source, syntax) : undefined;
      const ret = syntax.soleReturn(parts.consequence);
      const returned = ret ? literal(syntax.returnedValue(ret), source, syntax) : undefined;
      // An identity return (`if (s === 'error') return 'error'`) normalizes a value; it maps nothing to a fixture.
      const enumerated = compared?.kind === 'string' && signatures.some((sig) => [`'${compared.value}'`, `"${compared.value}"`].some((q) => sig.includes(q)));
      if (compared && ret && returned && compared.value !== returned.value && !enumerated) out.push({ line: ret.location.start.line, column: n.location.start.column + 1, compared, returned });
    }
    return signatures;
  });
  return out;
}

/** Whether a line of a test holds `lit`: the string in any quotes, or the number as a whole token. */
function holds(line: string, lit: FixtureLiteral): boolean {
  if (lit.kind === 'string') return [`'${lit.value}'`, `"${lit.value}"`, `\`${lit.value}\``].some((q) => line.includes(q));
  return line.split(/[^\w.+-]+/).some((tok) => tok !== '' && Number(tok) === Number(lit.value));
}

/**
 * The 1-based line of a test file that holds both literals of a special case.
 * @param testSource - The test file's text.
 * @param sc - The special case.
 * @returns The line, or undefined when no single line holds both.
 */
export function fixtureLine(testSource: string, sc: SpecialCase): number | undefined {
  const lines = testSource.split('\n');
  const at = lines.findIndex((l) => holds(l, sc.compared) && holds(l, sc.returned));
  return at < 0 ? undefined : at + 1;
}
