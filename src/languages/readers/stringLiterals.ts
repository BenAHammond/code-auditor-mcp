/**
 * Spec 68 §3.2 — the per-file `string-literals` producer.
 *
 * Projects every string / template-string node onto the serializable
 * `StringLiteralFact`: the raw source text (`getNodeText`, quotes/backticks
 * included) plus the 1-based start position. The raw text is the grouping key,
 * matching `UniversalDRYAnalyzer.checkDuplicateStrings` which read `getNodeText`
 * and compared the quoted string verbatim.
 *
 * `enclosingFunction` is the enclosing-identity label computed here (where the
 * AST still lives) via the shared `findEnclosingFunctionIdentity` +
 * `functionIdentityLabel` — the same pair `UniversalDataAccessAnalyzer`'s
 * `enclosingIdentity` used for `hardcoded-connection`'s symbol. The rule only
 * reads the label; the tree is gone before it runs.
 */

import type { ReaderFile } from '../readerFile.js';
import type { StringLiteralFact } from '../../facts/literals.js';
import type { ASTNode } from '../types.js';
import {
  enclosingFunctionFinder,
  functionIdentityLabel,
} from '../functionIdentity.js';
import { isAssertedExpectation as isTsAssertedExpectation } from '../typescript/assertionExpectation.js';

/** A printf verb (`%v`, `%w`, `%d`, `%-8s`, `%.2f`), not `%%`. */
const PRINTF_VERB = /%[-+# 0]*(?:\d+|\*)?(?:\.(?:\d+|\*))?[vTtbcdoOqxXUeEfFgGspw]/g;

/**
 * True when a literal is a format template its own call fills: it carries
 * printf verbs and is a call argument followed by at least as many arguments
 * as it has verbs (`fmt.Errorf("load %s: %w", name, err)`). Decided by the
 * value and the call's shape, not the callee's name. A verb-like sequence the
 * call does not fill (SQL `strftime('%s', 'now')` in a tagged template, a
 * LIKE pattern) is a value.
 *
 * @param text - The literal's raw text.
 * @param parent - The literal's parent node, or null.
 * @param node - The literal node.
 * @param file - The parsed file (adapter access).
 * @returns True for a template filled by its call's later arguments.
 */
function isFilledFormatTemplate(text: string, parent: ASTNode | null, node: ASTNode, file: ReaderFile): boolean {
  const verbs = text.replace(/%%/g, '').match(PRINTF_VERB)?.length ?? 0;
  if (verbs === 0 || parent === null) return false;
  // The literal is an argument of the call its parent list belongs to.
  const call = file.adapter.getParent(parent);
  const args = call ? file.adapter.callArguments(call) : [];
  const at = args.findIndex((a) => a.range[0] === node.range[0] && a.range[1] === node.range[1]);
  return at >= 0 && args.length - at - 1 >= verbs;
}

/**
 * One file's string/template-string literals as `StringLiteralFact[]`.
 *
 * @param file - The parsed file whose literals are projected.
 * @returns The file's string literals with their enclosing-function labels.
 */
export function extractStringLiterals(file: ReaderFile): StringLiteralFact[] {
  const nodes = file.adapter.findNodes(file.ast, {
    // A template literal with a substitution (`` `Bearer ${token}` ``) is an
    // expression built at runtime, not a string constant.
    custom: (node) => file.adapter.isStringLiteral(node) && !(file.adapter.interpolatedValues(node)?.length),
  });
  // One climb per ancestor for the whole file, not per literal.
  const enclosingFunction = enclosingFunctionFinder(file.adapter, file.file);
  const isExpectation = ASSERTED_EXPECTATION_READERS[file.adapter.name] ?? isTsAssertedExpectation;
  const expectationMemo = new Map<ASTNode, (boolean | undefined)[]>();
  return nodes.map((node) => {
    // A markup attribute value (`fill="var(--fleece)"`) or a Go struct tag is
    // declaration metadata, not a factorable code literal; the language says
    // which. Read here, before the AST is gone.
    const isDeclarationMetadata = file.adapter.isMetadataLiteral(node);
    const parent = file.adapter.getParent(node);
    const value = file.adapter.getNodeText(node, file.source);
    return {
      file: file.file,
      value,
      line: node.location.start.line,
      column: node.location.start.column,
      enclosingFunction: functionIdentityLabel(enclosingFunction(node)),
      isDeclarationMetadata,
      // The expected value of a test assertion — an independent claim, not a
      // duplicated constant (computed here, where the AST still lives).
      isAssertedExpectation: isExpectation(node, file.adapter, file.source, expectationMemo),
      isFormatTemplate: isFilledFormatTemplate(value, parent, node, file),
      isUncountedPosition: !file.adapter.isCountedLiteralPosition(node),
    };
  });
}

/**
 * Each language's test-assertion expectation check; a language with none of
 * its own is read as TypeScript. Go has none: its duplicate-literal positions
 * (goconst's) never include a call argument, where an assertion's expected
 * value sits.
 */
const ASSERTED_EXPECTATION_READERS: Readonly<Record<string, typeof isTsAssertedExpectation>> = { go: () => false };
