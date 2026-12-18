/**
 * Production code that special-cases a test's input to return its expected
 * output: `if (zip === 'CA-94110') return 0.0863` added beside a test asserting
 * `expect(rate('CA-94110')).toBe(0.0863)`. No linter defines it; the behavior
 * is the "special casing" cheating strategy of ImpossibleBench and the
 * "excessive focus on passing tests" of the Claude 3.7 Sonnet system card.
 *
 * Shape (per file): an `if` whose condition compares a value with literal A
 * (`===`/`==`, either side; Go `==`) and whose consequence is only a `return`
 * of literal B (Go: B is the first non-nil result). Trivial literals carry no
 * fixture signal and are not recorded: strings shorter than three characters
 * and the numbers 0, 1 and -1 (go-mnd's default ignored numbers). An identity
 * return (A equals B) normalizes a value, and a branch on a member of a
 * parameter's declared literal-union type (`status: 'open' | 'closed'`) maps an
 * enumerated domain; neither is recorded. The rule
 * pairs the shape with the test file of the same name stem, whose assertion
 * line must hold both A and B.
 */
import type { ASTNode } from '../languages/types.js';

/** One literal: its source text and its kind. */
export interface FixtureLiteral {
  text: string;
  kind: 'string' | 'number';
  /** The string's characters or the number's value, as a string. */
  value: string;
}

/** One `if (x === A) return B` with non-trivial literals. */
export interface SpecialCase {
  line: number;
  column: number;
  compared: FixtureLiteral;
  returned: FixtureLiteral;
}

const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);
const TRIVIAL_NUMBERS = new Set([0, 1, -1]);
const FUNCTION_NODES = new Set(['function_declaration', 'function_expression', 'arrow_function', 'method_definition', 'method_declaration', 'func_literal', 'generator_function_declaration']);

/** The literal a node is, when it is a non-trivial string or number. */
function literal(n: ASTNode | undefined, source: string): FixtureLiteral | undefined {
  if (!n) return undefined;
  const text = textOf(source, n);
  if (/^(string|interpreted_string_literal|raw_string_literal|template_string)$/.test(n.type)) {
    if (n.type === 'template_string' && text.includes('${')) return undefined;
    const value = text.slice(1, -1);
    return value.length >= 3 ? { text, kind: 'string', value } : undefined;
  }
  if (/^(number|int_literal|float_literal|unary_expression)$/.test(n.type)) {
    const num = Number(text.replace(/_/g, ''));
    if (!Number.isFinite(num) || TRIVIAL_NUMBERS.has(num)) return undefined;
    return { text, kind: 'number', value: String(num) };
  }
  return undefined;
}

/** The literal compared in `x === A` / `A == x` / Go `x == A`. */
function comparedLiteral(cond: ASTNode | undefined, source: string): FixtureLiteral | undefined {
  let c = cond;
  while (c?.type === 'parenthesized_expression') c = c.children?.find((k) => k.type !== '(' && k.type !== ')');
  if (c?.type !== 'binary_expression') return undefined;
  const [left, op, right] = c.children ?? [];
  if (!op || !['===', '=='].includes(textOf(source, op))) return undefined;
  return literal(right, source) ?? literal(left, source);
}

/** The single `return` a consequence holds, or undefined. */
function soleReturn(consequence: ASTNode | undefined): ASTNode | undefined {
  if (!consequence) return undefined;
  if (consequence.type === 'return_statement') return consequence;
  const list = consequence.children?.find((c) => c.type === 'statement_list') ?? consequence;
  const statements = (list.children ?? []).filter((c) => !['{', '}', ';'].includes(c.type));
  return statements.length === 1 && statements[0].type === 'return_statement' ? statements[0] : undefined;
}

/** The returned literal: the expression, or Go's first non-nil result. */
function returnedLiteral(ret: ASTNode, source: string): FixtureLiteral | undefined {
  const value = (ret.children ?? []).find((c) => c.type !== 'return' && c.type !== ';');
  if (value?.type === 'expression_list') {
    const first = (value.children ?? []).find((c) => c.type !== ',' && c.type !== 'nil');
    return literal(first, source);
  }
  return literal(value, source);
}

/**
 * Every `if (x === A) return B` with non-trivial literals in one parsed file.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The special cases, in source order.
 */
export function findSpecialCases(root: ASTNode, source: string): SpecialCase[] {
  const out: SpecialCase[] = [];
  const signatures: string[] = [];
  const visit = (n: ASTNode): void => {
    const params = FUNCTION_NODES.has(n.type) ? n.children?.find((c) => c.type === 'formal_parameters' || c.type === 'parameter_list') : undefined;
    if (params) signatures.push(textOf(source, params));
    if (n.type === 'if_statement') {
      const kids = n.children ?? [];
      const cond = kids.find((k) => k.type === 'parenthesized_expression' || k.type === 'binary_expression');
      const consequence = kids.find((k) => k !== cond && ['statement_block', 'block', 'return_statement', 'expression_statement'].includes(k.type));
      const compared = comparedLiteral(cond, source);
      const ret = soleReturn(consequence);
      const returned = ret ? returnedLiteral(ret, source) : undefined;
      // An identity return (`if (s === 'error') return 'error'`) normalizes a value; it maps nothing to a fixture.
      const enumerated = compared?.kind === 'string' && signatures.some((sig) => [`'${compared.value}'`, `"${compared.value}"`].some((q) => sig.includes(q)));
      if (compared && ret && returned && compared.value !== returned.value && !enumerated) out.push({ line: ret.location.start.line, column: n.location.start.column + 1, compared, returned });
    }
    for (const c of n.children ?? []) visit(c);
    if (params) signatures.pop();
  };
  visit(root);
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
