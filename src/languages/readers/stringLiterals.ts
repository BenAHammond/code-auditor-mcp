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
import { getRawNode } from '../tree-sitter/rawNode.js';
import {
  findEnclosingFunctionIdentity,
  functionIdentityLabel,
} from '../functionIdentity.js';
import { isAssertedExpectation as isTsAssertedExpectation } from '../typescript/assertionExpectation.js';
import { listedArguments } from '../callArguments.js';

/** A printf verb (`%v`, `%w`, `%d`, `%-8s`, `%.2f`), not `%%`. */
const PRINTF_VERB = /%[-+# 0]*(?:\d+|\*)?(?:\.(?:\d+|\*))?[vTtbcdoOqxXUeEfFgGspw]/g;

/** Argument-list node types: TypeScript's `arguments`, Go's `argument_list`. */
const ARGUMENT_LISTS = new Set(['arguments', 'argument_list']);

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
  if (verbs === 0 || parent === null || !ARGUMENT_LISTS.has(file.adapter.getNodeType(parent))) return false;
  const args = listedArguments(parent);
  const at = args.findIndex((a) => a.range[0] === node.range[0]);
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
    custom: (node) => file.adapter.isStringLiteral(node)
      && !(file.adapter.getNodeType(node) === 'template_string'
        && file.adapter.getChildren(node).some((c) => file.adapter.getNodeType(c) === 'template_substitution')),
  });
  return nodes.map((node) => {
    // A `string` node whose parent is a `jsx_attribute` is a markup attribute
    // value (`fill="var(--fleece)"`), not a factorable code literal. `getParent`
    // + `getNodeType` read the AST here, before it is gone. (A `template_string`
    // can only appear in markup inside a `jsx_expression`, so it never qualifies.)
    const parent = file.adapter.getParent(node);
    const parentType = parent !== null ? file.adapter.getNodeType(parent) : null;
    // A Go struct tag is the `tag` field of a `field_declaration`; a string
    // anywhere else in that node (none occurs) would not be its tag.
    const isGoStructTag = parent !== null && parentType === 'field_declaration'
      && getRawNode(parent).childForFieldName('tag')?.startIndex === getRawNode(node).startIndex;
    const isDeclarationMetadata = parentType === 'jsx_attribute' || isGoStructTag;
    const value = file.adapter.getNodeText(node, file.source);
    return {
      file: file.file,
      value,
      line: node.location.start.line,
      column: node.location.start.column,
      enclosingFunction: functionIdentityLabel(
        findEnclosingFunctionIdentity(node, file.adapter, file.file),
      ),
      isDeclarationMetadata,
      // The expected value of a test assertion — an independent claim, not a
      // duplicated constant (computed here, where the AST still lives).
      isAssertedExpectation: (ASSERTED_EXPECTATION_READERS[file.adapter.name] ?? isTsAssertedExpectation)(node, file.adapter, file.source),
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
