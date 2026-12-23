/**
 * Go secret candidates. Read by readers/secretCandidates.ts.
 */
import type { SecretCandidate } from '../../facts/security.js';
import type { ASTNode, LanguageAdapter } from '../types.js';
import { ARGUMENT_PUNCTUATION, siteOf, stringValue } from '../readers/secretSite.js';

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

/**
 * Project one Go node onto a secret candidate: a `const`/`var`/`:=`
 * declarator, an assignment, a keyed composite-literal element, or a call
 * with two or more string arguments.
 * @param node - Any node of the file.
 * @param adapter - The Go adapter.
 * @param sourceCode - The file's source text.
 * @param filePath - The file's path, carried on the candidate.
 * @returns The candidate with its position and site, or null when the node is not a credential position or has no string value.
 */
export function goSecretCandidateFor(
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
