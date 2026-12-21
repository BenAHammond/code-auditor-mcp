/**
 * The Go wire-schema reader: structs as the JSON shapes a server sends and
 * decodes, as `encoding/json` sees them (json tags, unexported fields,
 * embedded structs, `omitempty`), named primitives, and the string keys the
 * file writes into hand-built maps.
 */

import type { ASTNode } from '../types.js';
import type { WireField, WireSchemaFact, WireSchema, WireAlias } from '../../facts/wireSchema.js';
import { walkAST, getFieldNode, getNodeText } from '../adapterBridge.js';
import { wireKind, type PrimitiveTable } from '../wireKind.js';

const LANGUAGE = 'go';

/** Go primitive spellings. */
const PRIMITIVES: PrimitiveTable = {
  string: 'string',
  int: 'number', int8: 'number', int16: 'number', int32: 'number', int64: 'number',
  uint: 'number', uint8: 'number', uint16: 'number', uint32: 'number', uint64: 'number', uintptr: 'number',
  byte: 'number', rune: 'number',
  float32: 'number', float64: 'number',
  bool: 'boolean',
  'time.Time': 'datetime',
  // Already-encoded JSON, passed through as whatever value it holds.
  'json.RawMessage': 'any',
  any: 'any', 'interface{}': 'any', interface: 'any',
};

/** Primitives a named type can stand for on the wire. */
const NAMED_PRIMITIVES = new Set([
  'string', 'bool', 'int', 'int8', 'int16', 'int32', 'int64',
  'uint', 'uint8', 'uint16', 'uint32', 'uint64', 'float32', 'float64',
]);

/**
 * True when a Go type is a non-nilable value type, so always present: not a
 * pointer, slice, map, channel, function, or interface.
 * @param type The Go type text.
 * @returns Whether a field of this type is always sent.
 */
export function isGoValueType(type: string | undefined): boolean {
  if (!type) return false;
  const t = type.trim();
  if (t === 'interface' || t === 'interface{}' || t === 'any' || t === 'error') return false;
  // `[]` is a slice (nilable); `[N]` is a fixed-size array (a value).
  return !(t.startsWith('*') || t.startsWith('[]') || t.startsWith('map[') || t.startsWith('chan') || t.startsWith('<-chan') || t.startsWith('func'));
}

/**
 * The JSON name a Go struct field has, as `encoding/json` decides it: the
 * `json:"name"` tag when present, else the field name. Null for a field that
 * never reaches the wire: `json:"-"`, or unexported.
 * @param name The Go field name.
 * @param tag The raw struct tag, if any.
 * @returns The wire name and whether `omitempty` is set, or null.
 */
export function goJsonWireField(name: string, tag: string | undefined): { name: string; omitEmpty: boolean } | null {
  if (!name || !/^[A-Z]/.test(name)) return null;
  const m = /json:"([^"]*)"/.exec(tag ?? '');
  if (!m) return { name, omitEmpty: false };
  const [tagName, ...options] = m[1].split(',');
  if (tagName === '-' && options.length === 0) return null;
  return { name: tagName || name, omitEmpty: options.includes('omitempty') };
}

/** A struct's wire fields and the embedded types whose fields it carries. */
function structShape(structNode: ASTNode, source: string): { fields: WireField[]; includes: string[] } {
  const fields: WireField[] = [];
  const tagged: WireField[] = [];
  const includes: string[] = [];
  for (const child of structNode.children ?? []) {
    // tree-sitter-go wraps the fields in a `field_declaration_list`.
    for (const f of child.type === 'field_declaration_list' ? (child.children ?? []) : [child]) {
      if (f.type !== 'field_declaration') continue;
      const nameNode = getFieldNode(f, 'name');
      const typeNode = getFieldNode(f, 'type');
      const tagNode = getFieldNode(f, 'tag');
      const name = nameNode ? getNodeText(nameNode, source) : undefined;
      const type = typeNode ? getNodeText(typeNode, source).trim() : '';
      const tag = tagNode ? getNodeText(tagNode, source) : undefined;
      if (name) {
        const wire = goJsonWireField(name, tag);
        if (wire) fields.push({ name: wire.name, kind: wireKind(type, PRIMITIVES), declared: type, required: isGoValueType(type) && !wire.omitEmpty });
        continue;
      }
      if (!type) continue;
      // An embedded field: a json tag makes it one named field; untagged, its
      // own fields are lifted into this struct; `json:"-"` drops it.
      const tagName = /json:"([^",]+)/.exec(tag ?? '')?.[1];
      if (tagName === '-') continue;
      if (tagName) tagged.push({ name: tagName, kind: wireKind(type, PRIMITIVES), declared: type, required: !/omitempty/.test(tag ?? '') && !type.startsWith('*') });
      else includes.push(type.replace(/^\*/, '').replace(/^.*\./, ''));
    }
  }
  // A field declared on the struct itself wins over a tagged embedded one.
  const own = new Set(fields.map((f) => f.name));
  for (const f of tagged) if (!own.has(f.name)) { fields.push(f); own.add(f.name); }
  return { fields, includes };
}

/** String keys the file writes into maps (`map[string]any{"status": …}`,
 *  `body["assembled_by"] = …`). */
function mapKeys(root: ASTNode, source: string): string[] {
  const keys = new Set<string>();
  walkAST(root, (n) => {
    if (n.type !== 'interpreted_string_literal' && n.type !== 'raw_string_literal') return;
    const p = n.parent;
    const keyed = p?.type === 'literal_element' ? p.parent : p;
    const keyNode = p?.type === 'literal_element' ? p : n;
    const isKey = (keyed?.type === 'keyed_element' && keyed.children?.[0] === keyNode)
      || (p?.type === 'index_expression' && getFieldNode(p, 'index') === n);
    if (isKey) keys.add(getNodeText(n, source).slice(1, -1));
  });
  return [...keys];
}

/**
 * Read one Go file's wire facts.
 * @param root The file's syntax tree.
 * @param file The file path.
 * @param source The file's text.
 * @returns The file's wire facts.
 */
export function readGoWireSchemas(root: ASTNode, file: string, source: string): WireSchemaFact {
  const schemas: WireSchema[] = [];
  const aliases: WireAlias[] = [];
  walkAST(root, (node) => {
    if (node.type !== 'type_declaration') return;
    for (const spec of node.children ?? []) {
      if (spec.type !== 'type_spec') continue;
      const nameNode = getFieldNode(spec, 'name');
      const name = nameNode ? getNodeText(nameNode, source) : undefined;
      const typeNode = getFieldNode(spec, 'type');
      if (!name || !typeNode) continue;
      if (typeNode.type === 'struct_type') {
        schemas.push({ name, language: LANGUAGE, side: 'server', file, line: spec.location.start.line || 0, ...structShape(typeNode, source) });
      } else if (typeNode.type === 'type_identifier' && NAMED_PRIMITIVES.has(getNodeText(typeNode, source))) {
        aliases.push({ name, language: LANGUAGE, kind: wireKind(getNodeText(typeNode, source), PRIMITIVES) });
      }
    }
  });
  return { file, language: LANGUAGE, schemas, aliases, reads: [], sends: mapKeys(root, source) };
}
