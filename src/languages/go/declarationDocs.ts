/**
 * The Go `declaration-docs` reader: every top-level Go declaration go/doc
 * would list, with the text of the doc comment that documents it and go/doc's
 * convention that a doc comment opens with the declared name.
 *
 * go/doc (and golint/revive's `exported` rule, which the documentation rules
 * follow) attaches a doc comment to a declaration as follows:
 *   - a func or method: the comment group directly above it;
 *   - a type spec: its own comment group, or else its declaration's
 *     (`// G` above `type ( … )` documents every spec without its own);
 *   - a var/const spec: likewise its own, or else its declaration's.
 * A comment group is the run of comment lines directly above the declaration,
 * each on the line before the next, never a trailing comment that ends a line
 * of code. Its text is `ast.CommentGroup.Text()`: markers and the first space of
 * a line comment removed, directive lines (`//go:generate`, `//nolint:errcheck`)
 * dropped.
 *
 * One fact per declaration (a value spec with several names is one fact, named
 * by its first name, as golint judges it), exported or not, so the count oracle
 * can bound the fact exactly. The tree dies with the file.
 */

import type { DeclarationDocFact } from '../../facts/documentation.js';
import type { AST, ASTNode } from '../types.js';
import { getNodeText } from '../adapterBridge.js';
import { baseTypeName } from '../typeName.js';

/** A parsed Go file, as the reader needs it. */
interface GoFile {
  readonly file: string;
  readonly ast: AST;
  readonly source: string;
}

/** go/doc's directive lines, dropped from a comment's text: `//line`, `//extern`,
 *  `//export`, and any `//word:word` (`//go:embed`, `//nolint:errcheck`). */
const DIRECTIVE = /^\/\/(?:line |extern |export |[a-z0-9]+:[a-z0-9])/;

/**
 * `ast.CommentGroup.Text()` for the raw comment texts of one group.
 *
 * @param comments - The group's comments, as written (`// …` or `/* … *\/`).
 * @returns The comment text go/doc shows, without markers or directives.
 */
export function goCommentText(comments: readonly string[]): string {
  const lines: string[] = [];
  for (const raw of comments) {
    if (raw.startsWith('//')) {
      if (DIRECTIVE.test(raw)) continue;
      lines.push(raw.slice(2).replace(/^ /, ''));
    } else {
      lines.push(...raw.replace(/^\/\*/, '').replace(/\*\/$/, '').split('\n'));
    }
  }
  const trimmed = lines.map((l) => l.replace(/\s+$/, ''));
  while (trimmed.length && trimmed[0] === '') trimmed.shift();
  while (trimmed.length && trimmed[trimmed.length - 1] === '') trimmed.pop();
  return trimmed.join('\n');
}

/** The comment group directly above `node` among its parent's named children,
 *  or null when there is none. */
function docCommentAbove(node: ASTNode, source: string): string[] | null {
  const siblings = node.parent?.children ?? [];
  const index = siblings.indexOf(node);
  if (index <= 0) return null;
  const comments: string[] = [];
  let nextLine = node.location.start.line;
  for (let i = index - 1; i >= 0; i--) {
    const sibling = siblings[i];
    if (sibling.type !== 'comment' || sibling.location.end.line !== nextLine - 1) break;
    const before = siblings[i - 1];
    if (before && before.type !== 'comment' && before.location.end.line === sibling.location.start.line) break;
    comments.unshift(getNodeText(sibling, source));
    nextLine = sibling.location.start.line;
  }
  return comments.length > 0 ? comments : null;
}

/** True when a `type`/`var`/`const` declaration is a parenthesized group. */
function isParenthesized(decl: ASTNode, source: string): boolean {
  return /^\w+\s*\(/.test(getNodeText(decl, source));
}

/** Whether a comment names an identifier as a word of its own. */
function namesValue(comment: string, name: string): boolean {
  return new RegExp(`(^|[^\\w])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w])`).test(comment);
}

function isExportedName(name: string): boolean {
  return /^\p{Lu}/u.test(name);
}

function child(node: ASTNode, ...types: string[]): ASTNode | undefined {
  return (node.children ?? []).find((c) => types.includes(c.type));
}

/** The specs of a `type`/`var`/`const` declaration (a `var ( … )` wraps its
 *  specs in a `var_spec_list`). */
function specsOf(decl: ASTNode): ASTNode[] {
  const specTypes = ['type_spec', 'type_alias', 'var_spec', 'const_spec'];
  const direct = (decl.children ?? []).filter((c) => specTypes.includes(c.type));
  const list = child(decl, 'var_spec_list', 'const_spec_list');
  return list ? (list.children ?? []).filter((c) => specTypes.includes(c.type)) : direct;
}

function typeKindOf(spec: ASTNode): DeclarationDocFact['typeKind'] {
  if (child(spec, 'struct_type')) return 'struct';
  if (child(spec, 'interface_type')) return 'interface';
  return 'other';
}

/** The receiver's base type name of a method declaration, or undefined. */
function receiverOf(method: ASTNode, source: string): string | undefined {
  const receiver = child(method, 'parameter_list');
  const param = receiver && child(receiver, 'parameter_declaration');
  const type = param && [...(param.children ?? [])].reverse().find((c) => c.type !== 'identifier');
  return type ? baseTypeName(getNodeText(type, source)) : undefined;
}

/**
 * Every top-level declaration of one parsed Go file, with its doc text.
 *
 * @param file - The parsed Go file.
 * @returns One fact per func, method, type spec and value spec at package scope.
 */
export function extractGoDeclarationDocs(file: GoFile): DeclarationDocFact[] {
  const out: DeclarationDocFact[] = [];
  const { source } = file;
  const at = (n: ASTNode) => ({ line: n.location.start.line, column: n.location.start.column });
  // A comment group of directives alone (`//go:generate …`) has no text, and
  // go/doc shows no documentation for its declaration: that is no doc.
  const textOf = (comments: string[] | null) => (comments ? goCommentText(comments) || null : null);

  for (const decl of file.ast.root.children ?? []) {
    if (decl.type === 'function_declaration' || decl.type === 'method_declaration') {
      const nameNode = child(decl, 'identifier', 'field_identifier');
      if (!nameNode) continue;
      const name = getNodeText(nameNode, source);
      const method = decl.type === 'method_declaration';
      const receiver = method ? receiverOf(decl, source) : undefined;
      out.push({
        file: file.file, kind: method ? 'method' : 'function', noun: method ? 'method' : 'function', name, ...at(nameNode),
        exported: isExportedName(name),
        ...(method ? { receiver, receiverExported: isExportedName(receiver ?? '') } : {}),
        doc: textOf(docCommentAbove(decl, source)),
        declLine: decl.location.start.line, groupDoc: false,
        opensWithName: 'name',
      });
      continue;
    }
    const kind = decl.type === 'type_declaration' ? 'type' : decl.type === 'var_declaration' ? 'var' : decl.type === 'const_declaration' ? 'const' : null;
    if (!kind) continue;
    const declDoc = textOf(docCommentAbove(decl, source));
    const grouped = isParenthesized(decl, source);
    // The run of adjacent specs ending on the line above: its last line, and
    // the spec whose comment heads it with that comment's text.
    type SpecHeading = { name: string; text: string } | null;
    let run: { endLine: number; docOn: SpecHeading } | null = null;
    for (const spec of specsOf(decl)) {
      const nameNode = child(spec, 'type_identifier', 'identifier');
      if (!nameNode) continue;
      const name = getNodeText(nameNode, source);
      // A spec inside `( … )` may carry its own comment; a lone spec's comment
      // sits above its declaration.
      const own = grouped ? textOf(docCommentAbove(spec, source)) : null;
      const adjacent: boolean = run !== null && run.endLine === spec.location.start.line - 1;
      const heading: SpecHeading = own !== null ? { name, text: own } : adjacent && run ? run.docOn : null;
      const sharedDocOn = grouped && own === null && declDoc === null && heading !== null && namesValue(heading.text, name)
        ? heading.name
        : undefined;
      run = { endLine: spec.location.end.line, docOn: heading };
      out.push({
        file: file.file, kind: kind === 'type' ? 'type' : 'value', noun: kind, name, ...at(nameNode),
        exported: isExportedName(name),
        ...(kind === 'type' ? { typeKind: typeKindOf(spec) } : {}),
        doc: own ?? declDoc,
        ...(sharedDocOn ? { sharedDocOn } : {}),
        declLine: decl.location.start.line,
        groupDoc: grouped && declDoc !== null,
        // A type's comment may open with an article first ("A Store …").
        opensWithName: kind === 'type' ? 'name-after-article' : 'name',
      });
    }
  }
  return out;
}

/**
 * The oracle's count: the same top-level funcs, methods and specs the producer
 * walks, counted without reading any comment.
 *
 * @param file - The parsed Go file.
 * @returns How many facts the producer must emit.
 */
export function countGoDeclarations(file: GoFile): number {
  let n = 0;
  for (const decl of file.ast.root.children ?? []) {
    if (decl.type === 'function_declaration' || decl.type === 'method_declaration') {
      if (child(decl, 'identifier', 'field_identifier')) n++;
    } else if (decl.type === 'type_declaration' || decl.type === 'var_declaration' || decl.type === 'const_declaration') {
      n += specsOf(decl).filter((s) => child(s, 'type_identifier', 'identifier')).length;
    }
  }
  return n;
}
