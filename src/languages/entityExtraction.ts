/**
 * Shared helpers for the `cross-language-entities` readers: callee and
 * reference collection, names, signatures and the function-entity shape. Each
 * names every grammar's construct in one place (a body is `statement_block` in
 * TypeScript, `block` in Go); the per-language readers are
 * typescript/entities.ts and go/entities.ts.
 */

import type { ASTNode } from './types.js';
import type { CrossLanguageEntity, ParameterInfo } from '../facts/crossLanguage.js';

/** A function entity, whose metadata is always present. */
export type FunctionEntity = CrossLanguageEntity & { metadata: NonNullable<CrossLanguageEntity['metadata']> };
import { getNodeText, getFieldNode } from './adapterBridge.js';

/**
 * A function's body node: `statement_block` (TS/JS) or `block` (Go).
 *
 * @param node - A function, method or arrow node.
 * @returns The body, or undefined for a bodiless declaration.
 */
export function clBody(node: ASTNode): ASTNode | undefined {
  return node.children?.find(
    (c) => c.type === 'statement_block' || c.type === 'block',
  );
}

/**
 * A function's signature: its source text up to the body.
 *
 * @param node - A function, method or arrow node.
 * @param sourceCode - The file's source text.
 * @returns The trimmed signature text.
 */
export function clSignatureText(node: ASTNode, sourceCode: string): string {
  const body = clBody(node);
  const end = body ? body.range[0] : node.range[1];
  return sourceCode.slice(node.range[0], end).trim();
}

/**
 * A function's body source text.
 *
 * @param node - A function, method or arrow node.
 * @param sourceCode - The file's source text.
 * @returns The body text, or '' when there is none.
 */
export function clBodyText(node: ASTNode, sourceCode: string): string {
  const body = clBody(node);
  return body ? sourceCode.slice(body.range[0], body.range[1]) : '';
}

/**
 * A declaration's name: the `name` field (TS and Go alike), else its first
 * identifier child.
 *
 * @param node - A declaration node.
 * @param sourceCode - The file's source text.
 * @returns The name, or undefined when it has none.
 */
export function clNodeName(node: ASTNode, sourceCode: string): string | undefined {
  const field = getFieldNode(node, 'name');
  if (field) {
    const text = getNodeText(field, sourceCode);
    if (text) return text;
  }
  const id = node.children?.find((c) => c.type === 'identifier')
    ?? node.children?.find((c) => c.type === 'property_identifier');
  return id ? getNodeText(id, sourceCode) : undefined;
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
 * The names a function's body calls (TS and Go `call_expression`).
 *
 * @param node - A function, method or arrow node.
 * @param sourceCode - The file's source text.
 * @returns The callee names, deduplicated.
 */
export function clCollectCallees(node: ASTNode, sourceCode: string): string[] {
  const names = new Set<string>();
  const walk = (n: ASTNode): void => {
    if (n.type === 'call_expression') {
      const fn = getFieldNode(n, 'function') ?? n.children?.[0];
      const text = fn ? getNodeText(fn, sourceCode).trim() : '';
      if (text && /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(text)) {
        names.add(text);
      }
    }
    for (const child of n.children ?? []) walk(child);
  };
  walk(node);
  return [...names];
}

/**
 * Whether a function is declared inside another function (a closure).
 *
 * @param node - A function node.
 * @returns True when an enclosing function exists.
 */
export function clIsNestedFunction(node: ASTNode): boolean {
  let p: ASTNode | null = node.parent ?? null;
  while (p) {
    const t = p.type;
    if (
      t === 'function_declaration' ||
      t === 'method_definition' ||
      t === 'arrow_function' ||
      t === 'function_expression'
    ) {
      return true;
    }
    p = p.parent ?? null;
  }
  return false;
}

/** Declarations whose `name` field binds an identifier rather than referencing it. */
const CL_DECLARATION_PARENTS = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'function',
  'class_declaration',
  'class',
  'variable_declarator',
]);

/**
 * The identifiers a file refers to, for name-referenced liveness.
 *
 * @param node - The file's root node.
 * @param sourceCode - The file's source text.
 * @returns The referenced names.
 */
export function clCollectFileReferences(node: ASTNode, sourceCode: string): string[] {
  const names = new Set<string>();
  const isIdentPath = (t: string) => /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(t);
  const walk = (n: ASTNode): void => {
    const t = n.type;
    if (t === 'call_expression') {
      const fn = getFieldNode(n, 'function') ?? n.children?.[0];
      const text = fn ? getNodeText(fn, sourceCode).trim() : '';
      if (text && isIdentPath(text)) names.add(text);
    } else if (t === 'jsx_opening_element' || t === 'jsx_self_closing_element') {
      const nameNode = getFieldNode(n, 'name') ?? n.children?.[0];
      const text = nameNode ? getNodeText(nameNode, sourceCode).trim() : '';
      if (text && isIdentPath(text)) names.add(text);
    } else if (t === 'identifier') {
      // A bare identifier used as a value is a reference to whatever it names:
      // an argument (`arr.map(singularize)`), an array element, an export
      // (`export default LoginPage`, `export { consoleREPL }`), an assignment
      // (`module.exports = batchInsert`), an operand (`config.wrap || wrapEscape`)
      // or a JSX attribute value (`FallbackComponent={RootErrorFallback}`). Only
      // a declaration's own name (`function foo`, `const foo =`, `class Foo`) is
      // not a reference to it. Member accesses are `property_identifier` nodes
      // and never reach here. Orphan detection needs every value position: an
      // uncalled function reached only this way is live, and once orphan-ness
      // keys on inbound edges alone, nothing else stands in for this evidence.
      const parent = n.parent;
      const declName =
        parent && CL_DECLARATION_PARENTS.has(parent.type) ? getFieldNode(parent, 'name') : undefined;
      if (declName?.range[0] !== n.range[0]) {
        const text = getNodeText(n, sourceCode).trim();
        if (text && /^[A-Za-z_$][\w$]*$/.test(text)) names.add(text);
      }
    } else if (t === 'shorthand_property_identifier') {
      // `{ isValidHostname }` — the shorthand key doubles as a reference to the
      // in-scope function of the same name. A function wired up only through an
      // object literal (`FORMAT_VALIDATORS`) has no call edge, so without this
      // it reads orphaned even though it is genuinely referenced.
      const text = getNodeText(n, sourceCode).trim();
      if (text && /^[A-Za-z_$][\w$]*$/.test(text)) names.add(text);
    } else if (t === 'pair') {
      // `{ key: value }` — the *value* may be a bare identifier referencing a
      // function (`{ hostname: isValidHostname }`); the key is a property name,
      // not a reference, and must not be added.
      const value = getFieldNode(n, 'value');
      if (value?.type === 'identifier') {
        const text = getNodeText(value, sourceCode).trim();
        if (text && /^[A-Za-z_$][\w$]*$/.test(text)) names.add(text);
      }
    }
    for (const child of n.children ?? []) walk(child);
  };
  walk(node);
  return [...names];
}

/**
 * The identifiers a file binds to a whole module, so that `ns.fn()` through one
 * of them can still resolve to the module's free function `fn` while any other
 * member call (`client.conversations.history()`) cannot.
 *
 * TS/JS: `import * as ns from '…'`, `import ns = require('…')`, and
 * `const ns = require('…')`. Go: every imported package's name — its explicit
 * alias, else the import path's last segment (skipping a `vN` major-version
 * segment; also its `go-`-less / `.`-less spellings, since a Go package name
 * need not match its directory). Over-inclusion only keeps a call resolving as
 * it did before; under-inclusion would drop a real edge.
 *
 * @param root - The file's AST root.
 * @param sourceCode - The file's source text.
 * @param lang - The resolved language (`go` reads import specs).
 * @returns The file's namespace binding names.
 */
export function clCollectNamespaceBindings(root: ASTNode, sourceCode: string, lang: string): string[] {
  const names = new Set<string>();
  const unquote = (t: string) => t.replace(/^[`"']|[`"']$/g, '');
  const walk = (n: ASTNode): void => {
    const t = n.type;
    if (lang === 'go' && t === 'import_spec') {
      const alias = getFieldNode(n, 'name');
      const pathNode = getFieldNode(n, 'path');
      if (alias) {
        const a = getNodeText(alias, sourceCode).trim();
        if (a && a !== '_' && a !== '.') names.add(a);
      } else if (pathNode) {
        const segs = unquote(getNodeText(pathNode, sourceCode).trim()).split('/').filter(Boolean);
        let last = segs.pop() ?? '';
        if (/^v\d+$/.test(last) && segs.length > 0) last = segs.pop() ?? last;
        for (const cand of [last, last.replace(/^go-/, ''), last.split('.')[0], last.replace(/-/g, '')]) {
          if (/^[A-Za-z_][\w]*$/.test(cand)) names.add(cand);
        }
      }
      return;
    }
    if (t === 'namespace_import') {
      const id = n.children?.find((c) => c.type === 'identifier');
      if (id) names.add(getNodeText(id, sourceCode).trim());
    } else if (t === 'import_require_clause') {
      const id = n.children?.find((c) => c.type === 'identifier');
      if (id) names.add(getNodeText(id, sourceCode).trim());
    } else if (t === 'variable_declarator') {
      const nameNode = getFieldNode(n, 'name');
      const value = getFieldNode(n, 'value');
      if (nameNode?.type === 'identifier' && value?.type === 'call_expression') {
        const fn = getFieldNode(value, 'function') ?? value.children?.[0];
        if (fn && getNodeText(fn, sourceCode).trim() === 'require') {
          names.add(getNodeText(nameNode, sourceCode).trim());
        }
      }
    }
    for (const child of n.children ?? []) walk(child);
  };
  walk(root);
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
