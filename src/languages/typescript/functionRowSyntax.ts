/**
 * TypeScript / JavaScript answers to the function-row questions: no
 * receivers, typed locals or defer; the held value a miss leaves unchecked.
 */
import type { FunctionRowSyntax } from '../readers/functionIndex.js';
import { tsHeldValueLine } from './tsHeldValue.js';
import { tsCallReceiverRoot, tsCallResultNames } from './callResults.js';
import { clauseExportNames, isExported } from './tsDeclarations.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { tsErrorHandlingShape } from './errorHandlingShape.js';

/** TypeScript / JavaScript function-row syntax, and the default for a language without its own. */
export const TS_FUNCTION_ROW_SYNTAX: FunctionRowSyntax = {
  receiver: () => null,
  locals: () => null,
  heldValueLine: tsHeldValueLine,
  deferredReleases: () => [],
  isCall: (node) => node.type === 'call_expression',
  callReceiverRoot: tsCallReceiverRoot,
  callResultNames: tsCallResultNames,
  bodyText: (node, sourceCode) => {
    const body = getRawNode(node).namedChildren.find((c) => c?.type === 'statement_block');
    return body ? sourceCode.slice(body.startIndex, body.endIndex) : undefined;
  },
  errorHandlingShape: (node) => {
    const body = getRawNode(node).namedChildren.find((c) => c?.type === 'statement_block');
    return body ? tsErrorHandlingShape(body) : null;
  },
  isExported,
  exportedAs: clauseExportNames,
};
