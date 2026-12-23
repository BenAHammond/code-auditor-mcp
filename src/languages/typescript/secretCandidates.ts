/**
 * TypeScript / JavaScript secret candidates: the four credential positions
 * (declarator, assignment, object pair, a call with two or more string
 * arguments) in TypeScript's shapes. Read by readers/secretCandidates.ts.
 */
import type { SecretCandidate } from '../../facts/security.js';
import type { ASTNode, LanguageAdapter } from '../types.js';
import { ARGUMENT_PUNCTUATION, siteOf, stringValue } from '../readers/secretSite.js';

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

/**
 * Project one TypeScript node onto a secret candidate.
 * @param node - Any node of the file.
 * @param adapter - The TypeScript adapter.
 * @param sourceCode - The file's source text.
 * @param filePath - The file's path, carried on the candidate.
 * @returns The candidate with its position and site, or null when the node is not a credential position or has no string value.
 */
export function tsSecretCandidateFor(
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
