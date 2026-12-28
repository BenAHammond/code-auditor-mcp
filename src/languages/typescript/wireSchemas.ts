/**
 * The TypeScript wire-schema reader: interfaces as the JSON shapes a client
 * reads, type aliases that are a primitive on the wire, and every property
 * name the file's code reads or writes as a value.
 *
 * Serves `.ts`, `.tsx` and `.js` alike under one label, `typescript`: they are
 * one program, and a JavaScript file reading `raw.user_id` is evidence about
 * the TypeScript types beside it.
 */

import { walkEach } from '../astWalk.js';
import type { ASTNode } from '../types.js';
import type { WireField, WireSchemaFact, WireSchema, WireAlias } from '../../facts/wireSchema.js';
import { walkAST, getFieldNode, getNodeText } from '../adapterBridge.js';
import { wireKind, type PrimitiveTable } from '../wireKind.js';

const LANGUAGE = 'typescript';

/** TypeScript primitive spellings. */
const PRIMITIVES: PrimitiveTable = {
  string: 'string',
  number: 'number', bigint: 'number', integer: 'number', long: 'number', double: 'number', float: 'number',
  boolean: 'boolean', bool: 'boolean',
  Date: 'datetime',
  any: 'any', unknown: 'any', object: 'any',
};

/** A declaration's name: its `name` field, else its first identifier. */
function declarationName(node: ASTNode, source: string): string | undefined {
  const field = getFieldNode(node, 'name');
  const text = field ? getNodeText(field, source) : '';
  if (text) return text;
  const id = node.children?.find((c) => c.type === 'identifier') ?? node.children?.find((c) => c.type === 'property_identifier');
  return id ? getNodeText(id, source) : undefined;
}

/** An interface's own members. A member typed by an inline object
 *  (`records: Array<{ id: … }>`) owns that object's members; they are not
 *  the interface's. */
function interfaceFields(node: ASTNode, source: string): WireField[] {
  const fields: WireField[] = [];
  walkEach<ASTNode>(node, (x) => x.children, (n) => {
    if (n.type === 'property_signature') {
      const nameNode = getFieldNode(n, 'name') ?? n.children?.find((c) => c.type === 'property_identifier');
      const name = nameNode ? getNodeText(nameNode, source) : undefined;
      if (!name) return false;
      const typeNode = getFieldNode(n, 'type');
      // The annotation arrives with its colon (`: string`).
      const declared = (typeNode ? getNodeText(typeNode, source).trim() : '').replace(/^\s*:\s*/, '') || 'any';
      const optional = n.children?.some((c) => c.type === '?') ?? false;
      fields.push({ name, kind: wireKind(declared, PRIMITIVES), declared, required: !optional });
      return false;
    }
  });
  return fields;
}

/** The primitive an alias body stands for: `string`, `number`, `boolean`, or
 *  a union of string literals (a narrowed string). Null for anything else. */
function aliasKind(text: string): string | null {
  const t = text.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' ').trim().replace(/^\|\s*/, '');
  if (t === 'string' || t === 'number' || t === 'boolean') return t;
  const members = t.split('|').map((m) => m.trim()).filter((m) => m !== 'null' && m !== 'undefined');
  return members.length > 0 && members.every((m) => /^'[^']*'$|^"[^"]*"$/.test(m)) ? 'string' : null;
}

/** Type members name a field without reading one: a property an interface
 *  or type literal declares, or a class field. */
const DECLARING_MEMBERS = new Set(['property_signature', 'method_signature', 'public_field_definition']);

/** Every property name the file's code reads or writes as a value: member
 *  access, shorthand properties and patterns, string subscripts, object keys.
 *  A name a type only declares is left out: an unrelated type that declares
 *  the wire spelling is no evidence that this one is converted from it. */
function propertyNames(root: ASTNode, source: string): string[] {
  const names = new Set<string>();
  walkAST(root, (n) => {
    if (n.type === 'property_identifier' || n.type === 'shorthand_property_identifier' || n.type === 'shorthand_property_identifier_pattern') {
      if (!DECLARING_MEMBERS.has(n.parent?.type ?? '')) names.add(getNodeText(n, source));
    } else if (n.type === 'string_fragment' && n.parent?.parent?.type === 'subscript_expression') {
      names.add(getNodeText(n, source));
    } else if (n.type === 'string' && n.parent?.type === 'pair') {
      names.add(getNodeText(n, source).slice(1, -1));
    }
  });
  return [...names];
}

/** Every type name the file names: type annotations and references, and the
 *  names it imports or re-exports. A conversion of a type is code that names it. */
function referredTypes(root: ASTNode, source: string): string[] {
  const names = new Set<string>();
  walkAST(root, (n) => {
    if (n.type === 'type_identifier') names.add(getNodeText(n, source));
    else if ((n.type === 'import_specifier' || n.type === 'export_specifier') && n.children?.[0]) names.add(getNodeText(n.children[0], source));
  });
  return [...names];
}

/**
 * Read one TypeScript or JavaScript file's wire facts.
 * @param root The file's syntax tree.
 * @param file The file path.
 * @param source The file's text.
 * @returns The file's wire facts.
 */
export function readTypeScriptWireSchemas(root: ASTNode, file: string, source: string): WireSchemaFact {
  const schemas: WireSchema[] = [];
  const aliases: WireAlias[] = [];
  walkAST(root, (node) => {
    if (node.type === 'interface_declaration') {
      const name = declarationName(node, source);
      if (name) schemas.push({ name, language: LANGUAGE, side: 'client', file, line: node.location.start.line || 0, fields: interfaceFields(node, source), includes: [] });
    } else if (node.type === 'type_alias_declaration') {
      const name = declarationName(node, source);
      const value = getFieldNode(node, 'value');
      const kind = value ? aliasKind(getNodeText(value, source)) : null;
      if (name && kind) aliases.push({ name, language: LANGUAGE, kind });
    }
  });
  // JavaScript names no types, so which types its reads convert is unknown:
  // leave `refers` unset and its reads count for every type, as they always did.
  const typed = /\.[mc]?tsx?$/.test(file);
  return { file, language: LANGUAGE, schemas, aliases, reads: propertyNames(root, source), sends: [], ...(typed ? { refers: referredTypes(root, source) } : {}) };
}
