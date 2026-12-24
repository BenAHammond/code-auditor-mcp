/**
 * Which of a file's top-level string bindings are *published*: every use of
 * the binding writes it as the body of an HTTP response. A value the code
 * serves to any client (a domain-verification token answered at
 * `/.well-known/…`) is public data, not a credential, so `hardcoded-secret`
 * does not judge it by its name.
 *
 * A response write is recognised by where its receiver comes from, not by the
 * receiver's name:
 *
 * - TypeScript/JavaScript: a method call on a parameter of a callback passed
 *   to a route registration (`app.get(path, (c) => c.text(T))`,
 *   `router.post(path, (req, res) => res.send(T))`).
 * - Go: a write to a parameter typed `http.ResponseWriter`
 *   (`w.Write([]byte(T))`, `fmt.Fprint(w, T)`, `io.WriteString(w, T)`).
 *
 * A binding that is exported, or has any other use (an outbound call's
 * header, an SDK constructor, a comparison), is not published.
 */

import type { ASTNode, LanguageAdapter } from '../types.js';
import { walkAST } from '../adapterBridge.js';
import { GO_PUBLISH_SYNTAX } from '../go/publishSyntax.js';
import { TS_PUBLISH_SYNTAX } from '../typescript/publishSyntax.js';

const text = (n: ASTNode, adapter: LanguageAdapter, src: string): string => adapter.getNodeText(n, src);

/** A top-level binding's name node and whether it is exported. */
export interface TopLevelBinding {
  name: ASTNode;
  exported: boolean;
}

/** What the published-value walk asks of a language. */
export interface PublishSyntax {
  /** A top-level declaration's name node and whether it is exported, or null for any other node. */
  topLevelBinding(node: ASTNode, adapter: LanguageAdapter, src: string): TopLevelBinding | null;
  /** Whether an identifier is written directly as an HTTP response body. */
  isResponseBody(ref: ASTNode, adapter: LanguageAdapter, src: string): boolean;
  /** How a node names a binding: `plain` (an identifier), `shorthand` (an
   *  object shorthand property, `{ config }`), or null when it names none. */
  referenceKind(node: ASTNode): 'plain' | 'shorthand' | null;
}

/** Each language's answers; a language with none of its own is read as TypeScript. */
const SYNTAX: Readonly<Record<string, PublishSyntax>> = { go: GO_PUBLISH_SYNTAX };

/**
 * The name nodes of a file's top-level, unexported bindings whose every use in
 * the file writes them as an HTTP response body.
 *
 * @param root - The file's AST root.
 * @param format - The file's format (`go`, `typescript`, `tsx`, `javascript`).
 * @param adapter - The language adapter (for node text).
 * @param src - The file's source text.
 * @returns The published bindings' declaration name nodes.
 */
export function publishedBindings(root: ASTNode, format: string, adapter: LanguageAdapter, src: string): Set<ASTNode> {
  const syntax = SYNTAX[format] ?? TS_PUBLISH_SYNTAX;
  const declared = new Map<string, ASTNode>();
  const disqualified = new Set<string>();
  walkAST(root, (node) => {
    const binding = syntax.topLevelBinding(node, adapter, src);
    if (!binding) return;
    const name = text(binding.name, adapter, src);
    if (binding.exported || declared.has(name)) disqualified.add(name);
    declared.set(name, binding.name);
  });
  if (declared.size === 0) return new Set();

  const used = new Set<string>();
  walkAST(root, (node) => {
    const kind = syntax.referenceKind(node);
    if (!kind) return;
    const name = text(node, adapter, src);
    const decl = declared.get(name);
    if (!decl || node === decl) return;
    used.add(name);
    if (kind !== 'plain' || !syntax.isResponseBody(node, adapter, src)) disqualified.add(name);
  });
  return new Set([...declared].filter(([n]) => used.has(n) && !disqualified.has(n)).map(([, node]) => node));
}
