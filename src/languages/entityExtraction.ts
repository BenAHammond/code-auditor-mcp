/**
 * Shared helpers for the `cross-language-entities` readers: callees, names,
 * signatures, references and the function-entity shape. Each language module
 * supplies its vocabulary ({@link EntityGrammar}); nothing here names a grammar
 * node. The per-language readers are typescript/entities.ts and go/entities.ts.
 */

import { walkASTNodes } from './astWalk.js';
import type { ASTNode } from './types.js';
import type { CrossLanguageEntity, ParameterInfo } from '../facts/crossLanguage.js';

/** A function entity, whose metadata is always present. */
export type FunctionEntity = CrossLanguageEntity & { metadata: NonNullable<CrossLanguageEntity['metadata']> };
import { getNodeText, getFieldNode } from './adapterBridge.js';

/** One grammar's vocabulary for the entity helpers. */
export interface EntityGrammar {
  /** A function's statement-body node types (`statement_block`, `block`). */
  readonly bodies: ReadonlySet<string>;
  /** Call node types; each names its callee in the `function` field (else its first child). */
  readonly calls: ReadonlySet<string>;
  /** Child node types holding a declaration's name when it has no `name` field, tried in order. */
  readonly nameChildren: readonly string[];
}

/** A name or dotted name path (`fn`, `pkg.Fn`, `a.b.c`). */
export const IDENT_PATH = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;

/**
 * The callee text of a call node, when it is a name or dotted name path.
 *
 * @param call - A call node.
 * @param sourceCode - The file's source text.
 * @returns The callee path, or undefined for any other callee.
 */
export function clCalleePath(call: ASTNode, sourceCode: string): string | undefined {
  const fn = getFieldNode(call, 'function') ?? call.children?.[0];
  const text = fn ? getNodeText(fn, sourceCode).trim() : '';
  return text && IDENT_PATH.test(text) ? text : undefined;
}

/**
 * A function's statement body.
 *
 * @param node - A function, method or arrow node.
 * @param grammar - The file's entity vocabulary.
 * @returns The body, or undefined for a bodiless declaration or an expression body.
 */
export function clBody(node: ASTNode, grammar: EntityGrammar): ASTNode | undefined {
  return node.children?.find((c) => grammar.bodies.has(c.type));
}

/**
 * A function's signature: its source text up to the body.
 *
 * @param node - A function, method or arrow node.
 * @param sourceCode - The file's source text.
 * @param grammar - The file's entity vocabulary.
 * @returns The trimmed signature text.
 */
export function clSignatureText(node: ASTNode, sourceCode: string, grammar: EntityGrammar): string {
  const body = clBody(node, grammar);
  const end = body ? body.range[0] : node.range[1];
  return sourceCode.slice(node.range[0], end).trim();
}

/**
 * A function's body source text.
 *
 * @param node - A function, method or arrow node.
 * @param sourceCode - The file's source text.
 * @param grammar - The file's entity vocabulary.
 * @returns The body text, or '' when there is none.
 */
export function clBodyText(node: ASTNode, sourceCode: string, grammar: EntityGrammar): string {
  const body = clBody(node, grammar);
  return body ? sourceCode.slice(body.range[0], body.range[1]) : '';
}

/**
 * A declaration's name: the `name` field, else its first child of the
 * grammar's name types.
 *
 * @param node - A declaration node.
 * @param sourceCode - The file's source text.
 * @param grammar - The file's entity vocabulary.
 * @returns The name, or undefined when it has none.
 */
export function clNodeName(node: ASTNode, sourceCode: string, grammar: EntityGrammar): string | undefined {
  const field = getFieldNode(node, 'name');
  if (field) {
    const text = getNodeText(field, sourceCode);
    if (text) return text;
  }
  for (const type of grammar.nameChildren) {
    const id = node.children?.find((c) => c.type === type);
    if (id) return getNodeText(id, sourceCode);
  }
  return undefined;
}

/**
 * An entity's stable id.
 *
 * @param filePath - The declaring file.
 * @param type - The entity type (`function`, `class`, `struct`…).
 * @param name - The entity's name.
 * @param line - Its declaration line.
 * @returns The id.
 */
export function clEntityId(filePath: string, type: string, name: string, line: number): string {
  return `${filePath}::${type}::${name}::${line}`;
}

/**
 * The names a function's body calls.
 *
 * @param node - A function, method or arrow node.
 * @param sourceCode - The file's source text.
 * @param grammar - The file's entity vocabulary.
 * @returns The callee names, deduplicated.
 */
export function clCollectCallees(node: ASTNode, sourceCode: string, grammar: EntityGrammar): string[] {
  const names = new Set<string>();
  walkASTNodes(node, (n) => {
    if (!grammar.calls.has(n.type)) return;
    const callee = clCalleePath(n, sourceCode);
    if (callee) names.add(callee);
  });
  return [...names];
}





/**
 * A function entity with its callees and visibility.
 *
 * @param opts - The function's name, location, signature, body, parameters,
 *   callees, exportedness, complexity and whether it is a method.
 * @returns The entity, its metadata always present.
 */
export function clMakeFunction(opts: {
  filePath: string;
  lang: string;
  name: string;
  line: number;
  signature: string;
  purpose: string;
  params: ParameterInfo[];
  callees: string[];
  exported: boolean;
  complexity: number;
  isMethod?: boolean;
}): FunctionEntity {
  const { filePath, lang, name, line, signature, purpose, params, callees, exported, complexity, isMethod = false } = opts;
  return {
    id: clEntityId(filePath, 'function', name, line),
    name,
    language: lang,
    file: filePath,
    type: 'function',
    signature,
    parameters: params,
    startLine: line,
    visibility: exported ? 'public' : 'private',
    complexity,
    calls: [],
    calledBy: [],
    purpose,
    context: '',
    searchTokens: [name.toLowerCase()],
    metadata: { callees, isMethod },
  };
}
