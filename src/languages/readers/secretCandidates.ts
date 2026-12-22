/**
 * Spec 68 §3.2 — the per-file `secret-candidates` producer.
 *
 * Projects the credential-position strings a source file holds onto the
 * serializable `SecretCandidate` fact. It re-homes the *extraction* half of
 * `UniversalSecretsAnalyzer` — `inspectNode`'s four cases and the AST-dependent
 * helpers it used (`stringValue`, `directStringChild`, `declaratorName`,
 * `assignmentKey`, `pairKeyAndValue`) — while leaving the *classification*
 * (`isSecretName`, `looksLikeRealSecret`, `isCredentialSelector`) to the rule. The producer only projects what the AST
 * makes reachable: a candidate's name/key/args plus the enclosing node's start
 * position (the legacy analyzer anchored at the enclosing node, not the string).
 *
 * A `call` candidate carries the sibling string-argument *values* (not nodes) so
 * the rule can re-run the selector/secret split `checkCredentialCall` did. The
 * producer emits a call candidate only when the call has ≥2 string arguments
 * (the legacy early-return), but does not apply `isCredentialSelector` — that is
 * the rule's pure decision over the extracted text.
 */

import type { ReaderFile } from '../readerFile.js';
import type { SecretCandidate } from '../../facts/security.js';
import { walkAST } from '../adapterBridge.js';
import { publishedBindings } from './publishedValues.js';
import type { ASTNode, LanguageAdapter } from '../types.js';

/** Argument-list children that are not arguments. */
const ARGUMENT_PUNCTUATION = new Set(['(', ')', ',', 'comment']);

/** Extract the raw text of a `string` literal, preferring the `string_fragment`
 *  child (content without quotes) and falling back to stripping delimiters. */
function stringValue(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string {
  const frag = node.children?.find((c) => c.type === 'string_fragment');
  if (frag) return adapter.getNodeText(frag, sourceCode);
  let text = adapter.getNodeText(node, sourceCode).trim();
  if (
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith('`') && text.endsWith('`'))
  ) {
    text = text.slice(1, -1);
  }
  return text;
}

/** Find a direct `string` child (the literal value), not a nested one. */
function directStringChild(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | null {
  for (const c of node.children ?? []) {
    if (c.type === 'string') return stringValue(c, adapter, sourceCode);
  }
  return null;
}

/** Extract the variable name from a `variable_declarator`. */
function declaratorName(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | null {
  const name = node.children?.find((c) => c.type === 'identifier');
  return name ? adapter.getNodeText(name, sourceCode) : null;
}

/** Extract the assigned field name from an `assignment_expression` left side. */
function assignmentKey(node: ASTNode, adapter: LanguageAdapter, sourceCode: string): string | null {
  const left = node.children?.find(
    (c) => c.type === 'member_expression' || c.type === 'subscript_expression' || c.type === 'identifier',
  );
  if (!left) return null;
  if (left.type === 'member_expression') {
    const prop = left.children?.find((c) => c.type === 'property_identifier');
    return prop ? adapter.getNodeText(prop, sourceCode) : null;
  }
  if (left.type === 'subscript_expression') {
    const key = left.children?.find((c) => c.type === 'string');
    return key ? stringValue(key, adapter, sourceCode) : null;
  }
  return adapter.getNodeText(left, sourceCode);
}

/** Extract `{ key, value }` from an object `pair` node. */
function pairKeyAndValue(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
): { key: string; value: string } | null {
  const strings = (node.children ?? []).filter((c) => c.type === 'string');
  if (strings.length === 0) return null;
  const keyNode = node.children?.find((c) => c.type === 'property_identifier') ?? strings[0];
  const valueNode = strings[strings.length - 1];
  if (valueNode === keyNode && strings.length < 2) return null;
  const key = keyNode.type === 'property_identifier'
    ? adapter.getNodeText(keyNode, sourceCode)
    : stringValue(keyNode, adapter, sourceCode);
  const value = stringValue(valueNode, adapter, sourceCode);
  return { key, value };
}

/** Where a candidate sits: its node's start, and its last line (a value may
 *  sit below the name, `const KEY =\n  "…"`). */
function siteOf(node: ASTNode, filePath: string): { file: string; line: number; column: number; endLine: number } {
  const { start, end } = node.location;
  return { file: filePath, line: start.line, column: start.column, endLine: end.line };
}
/** Project one node onto a candidate, or `null` when it is not a credential
 *  position (or has no string value to carry). */
function candidateFor(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  filePath: string,
): SecretCandidate | null {
  const loc = siteOf(node, filePath);

  // 1. `const <name> = '<value>'`
  if (node.type === 'variable_declarator') {
    const name = declaratorName(node, adapter, sourceCode);
    const value = directStringChild(node, adapter, sourceCode);
    if (name && value !== null) return { position: 'declarator', name, value, ...loc };
    return null;
  }

  // 2. `<obj>.<field> = '<value>'` / `<field> = '<value>'`
  if (node.type === 'assignment_expression') {
    const key = assignmentKey(node, adapter, sourceCode);
    const value = directStringChild(node, adapter, sourceCode);
    if (key && value !== null) return { position: 'assignment', name: key, value, ...loc };
    return null;
  }

  // 3. `{ <key>: '<value>' }`
  if (node.type === 'pair') {
    const pv = pairKeyAndValue(node, adapter, sourceCode);
    if (pv) return { position: 'pair', name: pv.key, value: pv.value, ...loc };
    return null;
  }

  // 4. `fn('<selector>', '<secret>')` — a call with ≥2 string arguments.
  if (node.type === 'call_expression') {
    const argsNode = node.children?.find((c) => c.type === 'arguments');
    if (!argsNode) return null;
    const allArgs = (argsNode.children ?? []).filter((c) => !ARGUMENT_PUNCTUATION.has(c.type));
    const stringArgs = allArgs.filter((c) => c.type === 'string');
    if (stringArgs.length < 2) return null;
    return { position: 'call', args: stringArgs.map((a) => stringValue(a, adapter, sourceCode)), argIndex: stringArgs.map((a) => allArgs.indexOf(a)), ...loc };
  }

  return null;
}

/**
 * One file's credential-position strings as `SecretCandidate[]`.
 *
 * @param file - The parsed file whose credential-position strings are projected.
 * @returns The file's candidate secret strings with their positions.
 */
export function extractSecretCandidates(file: ReaderFile): SecretCandidate[] {
  const out: SecretCandidate[] = [];
  const pick = CANDIDATE_READERS[file.format] ?? candidateFor;
  const published = publishedBindings(file.ast.root, file.format, file.adapter, file.source);
  walkAST(file.ast.root, (node) => {
    const candidate = pick(node, file.adapter, file.source, file.file);
    if (!candidate) return;
    if (candidate.position !== 'call' && published.size > 0
      && node.children?.some((c) => c.type === 'identifier' && published.has(c))) {
      candidate.published = true;
    }
    out.push(candidate);
  });
  return out;
}

// ── Go ────────────────────────────────────────────────────────────────────────
// The same four positions, in tree-sitter-go's shapes:
//   declarator  `const apiKey = "…"`, `var x = "…"`, `token := "…"`
//   assignment  `cfg.Password = "…"`, `m["secret"] = "…"`
//   pair        `Config{Password: "…"}`, `map[string]string{"token": "…"}`
//   call        `f("user", "pass")`

/** The first string-literal expression in an expression_list (or the node). */
function goStringIn(node: ASTNode | undefined, adapter: LanguageAdapter, sourceCode: string): string | null {
  if (!node) return null;
  if (adapter.isStringLiteral(node)) return stringValue(node, adapter, sourceCode);
  if (node.type === 'expression_list' || node.type === 'literal_element') {
    const first = node.children?.find((c) => c.type !== ',');
    return first && adapter.isStringLiteral(first) ? stringValue(first, adapter, sourceCode) : null;
  }
  return null;
}

/** The trailing name of an assignment target: `cfg.Password` → `Password`,
 *  `m["secret"]` → `secret`, `token` → `token`. */
function goTargetName(node: ASTNode | undefined, adapter: LanguageAdapter, sourceCode: string): string | null {
  if (!node) return null;
  const target = node.type === 'expression_list' ? node.children?.find((c) => c.type !== ',') : node;
  if (!target) return null;
  if (target.type === 'identifier') return adapter.getNodeText(target, sourceCode);
  if (target.type === 'selector_expression') {
    const field = target.children?.find((c) => c.type === 'field_identifier');
    return field ? adapter.getNodeText(field, sourceCode) : null;
  }
  if (target.type === 'index_expression') {
    const key = target.children?.find((c) => adapter.isStringLiteral(c));
    return key ? stringValue(key, adapter, sourceCode) : null;
  }
  return null;
}

function goCandidateFor(
  node: ASTNode,
  adapter: LanguageAdapter,
  sourceCode: string,
  filePath: string,
): SecretCandidate | null {
  const loc = siteOf(node, filePath);
  const kids = node.children ?? [];
  if (node.type === 'const_spec' || node.type === 'var_spec') {
    const name = kids.find((c) => c.type === 'identifier');
    const value = goStringIn(kids.find((c) => c.type === 'expression_list'), adapter, sourceCode);
    if (name && value !== null) return { position: 'declarator', name: adapter.getNodeText(name, sourceCode), value, ...loc };
    return null;
  }
  if (node.type === 'short_var_declaration' || node.type === 'assignment_statement') {
    const lists = kids.filter((c) => c.type === 'expression_list');
    if (lists.length < 2) return null;
    const name = goTargetName(lists[0], adapter, sourceCode);
    const value = goStringIn(lists[lists.length - 1], adapter, sourceCode);
    if (!name || value === null) return null;
    const position = node.type === 'short_var_declaration' ? 'declarator' : 'assignment';
    return { position, name, value, ...loc };
  }
  if (node.type === 'keyed_element') {
    const parts = kids.filter((c) => c.type !== ':');
    if (parts.length < 2) return null;
    const keyNode = parts[0].type === 'literal_element' ? parts[0].children?.[0] : parts[0];
    const value = goStringIn(parts[parts.length - 1], adapter, sourceCode);
    if (!keyNode || value === null) return null;
    const key = adapter.isStringLiteral(keyNode)
      ? stringValue(keyNode, adapter, sourceCode)
      : adapter.getNodeText(keyNode, sourceCode);
    return { position: 'pair', name: key, value, ...loc };
  }
  if (node.type === 'call_expression') {
    const args = kids.find((c) => c.type === 'argument_list');
    const allArgs = (args?.children ?? []).filter((c) => !ARGUMENT_PUNCTUATION.has(c.type));
    const strings = allArgs.filter((c) => adapter.isStringLiteral(c));
    if (strings.length < 2) return null;
    return { position: 'call', args: strings.map((a) => stringValue(a, adapter, sourceCode)), argIndex: strings.map((a) => allArgs.indexOf(a)), ...loc };
  }
  return null;
}

/** Each language's candidate reader; a language with none of its own is read as TypeScript. */
const CANDIDATE_READERS: Readonly<Record<string, typeof candidateFor>> = { go: goCandidateFor };
