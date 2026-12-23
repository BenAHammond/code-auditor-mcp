/**
 * Go's answers to the file-symbols reader: a call to the builtin `panic`
 * raises. Go has no method access modifiers (visibility is the name's case,
 * which the adapter reports), no inline-callable skip, and no `instanceof`.
 */
import type { ASTNode } from '../types.js';
import type { FileSymbolSyntax } from '../readers/fileSymbols.js';
import { walkAST } from '../adapterBridge.js';

/** True when the subtree calls the builtin `panic`. */
function raises(node: ASTNode, adapter: Parameters<FileSymbolSyntax['raises']>[1], sourceCode: string): boolean {
  let found = false;
  walkAST(node, (n) => {
    const callee = n.type === 'call_expression' ? n.children?.[0] : undefined;
    if (callee?.type === 'identifier' && adapter.getNodeText(callee, sourceCode) === 'panic') found = true;
  });
  return found;
}

/** Go's syntax for extractFileSymbols: the reader picks it for files whose language is go. */
export const GO_FILE_SYMBOL_SYNTAX: FileSymbolSyntax = {
  raises,
  isNonPublicMethod: () => false,
  isInlineCallable: () => false,
  instanceofTargets: () => [],
};
