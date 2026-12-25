/**
 * Go's answers to the function-row questions: a method's receiver, typed
 * locals, the held value a miss leaves unchecked, and deferred releases.
 */
import type { FunctionRowSyntax } from '../readers/functionIndex.js';
import { goReceiver } from './goReceiver.js';
import { goLocals } from './goLocals.js';
import { goHeldValueLine } from './goHeldValue.js';
import { goDeferredReleases } from './goDeferredReleases.js';
import { goCallReceiverRoot, goCallResultNames } from './callResults.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { goErrorHandlingShape } from './errorHandlingShape.js';

/** Go's function-row syntax: extractFunctionIndex picks it for files whose language is go. */
export const GO_FUNCTION_ROW_SYNTAX: FunctionRowSyntax = {
  receiver: goReceiver,
  locals: goLocals,
  heldValueLine: goHeldValueLine,
  deferredReleases: goDeferredReleases,
  isCall: (node) => node.type === 'call_expression',
  callReceiverRoot: goCallReceiverRoot,
  callResultNames: goCallResultNames,
  bodyText: (node, sourceCode) => {
    const body = getRawNode(node).namedChildren.find((c) => c?.type === 'block');
    return body ? sourceCode.slice(body.startIndex, body.endIndex) : undefined;
  },
  errorHandlingShape: (node) => {
    const body = getRawNode(node).namedChildren.find((c) => c?.type === 'block');
    return body ? goErrorHandlingShape(body) : null;
  },
  // A Go name is exported when it starts with an upper-case letter; every Go
  // row passes its own answer, so this only stands behind the contract.
  isExported: (node) => /^\p{Lu}/u.test(getRawNode(node).childForFieldName('name')?.text ?? ''),
};
