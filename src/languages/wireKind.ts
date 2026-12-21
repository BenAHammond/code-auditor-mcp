/**
 * Folding a source type spelling into the shared JSON kind spelling of
 * {@link WireField.kind}, for the language readers. Each reader passes its own
 * primitive table; the container spellings below cover the languages read so
 * far (`[]T`, `T[]`, `Array<T>`, `map[K]V`, `Record<K,V>`).
 */

import type { WireField } from '../facts/wireSchema.js';

/** A language's primitive spellings mapped to `string`, `number`, `boolean`,
 *  `any`, or `datetime` (a string on the wire). */
export type PrimitiveTable = Readonly<Record<string, string>>;

/** Union members that add nullability and nothing else. */
const NULL_MARKERS = new Set(['null', 'undefined', 'void', 'nil']);

/** Drop nullability: leading `*` / `?` markers and null union members. A
 *  union of only null markers is `null`; a real union stays joined. */
function stripNullability(type: string): string {
  let t = type.trim();
  while (t.startsWith('*') || t.startsWith('?')) t = t.slice(1).trim();
  if (!t.includes('|')) return t;
  const members = t.split('|').map((m) => m.trim()).filter((m) => !NULL_MARKERS.has(m));
  if (members.length === 0) return 'null';
  return members.length === 1 ? members[0] : members.join('|');
}

/** Containers folded (`list<…>`, `map<…,…>`), primitives mapped, recursively. */
function normalize(type: string, primitives: PrimitiveTable): string {
  // One line, no comments: a multi-line inline type reads as its one-line spelling.
  const t = stripNullability(type.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ' ').replace(/\s+/g, ' '));
  if (!t) return 'any';
  let m = t.match(/^map\[(.+)\](.+)$/) ?? t.match(/^(?:Record|Map)<(.+),\s*(.+)>$/);
  if (m) return `map<${normalize(m[1], primitives)},${normalize(m[2], primitives)}>`;
  m = t.match(/^\[\](.+)$/) ?? t.match(/^\[[0-9]*\](.+)$/) ?? t.match(/^\((.+)\)\[\]$/) ?? t.match(/^(.+)\[\]$/) ?? t.match(/^(?:Array|List|ArrayList)<(.+)>$/);
  if (m) return `list<${normalize(m[1], primitives)}>`;
  return primitives[t] || t;
}

/** A union of only string literals (`'raw' | 'done'`): a string the reader narrows. */
const LITERAL_UNION = /^'[^']*'(?:\|'[^']*')*$|^"[^"]*"(?:\|"[^"]*")*$/;

/**
 * A source type as its JSON kind: containers and primitives folded, a date a
 * `string` (JSON has no date), a string-literal union a `string`, inside lists
 * and maps too. A declared type name passes through for alias resolution.
 * @param type The type as the source spells it.
 * @param primitives The reader's primitive table.
 * @returns The JSON kind.
 */
export function wireKind(type: string, primitives: PrimitiveTable): WireField['kind'] {
  return normalize(type, primitives)
    .replace(/\bdatetime\b/g, 'string')
    .replace(/(^|[<,])([^<>,]+)(?=$|[>,])/g, (_m, pre: string, t: string) => pre + (LITERAL_UNION.test(t.trim()) ? 'string' : t));
}
