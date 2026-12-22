/**
 * Groups of a type's field names that share a word, as candidates for splitting
 * an oversized struct: `DbInstance`, `DbRetainOnDelete` share the leading word
 * `Db`; `MinNodeCount`, `MaxNodeCount` share the trailing words `NodeCount`.
 * Pure: names in, groups out.
 */

/** A set of fields that share a word, and the pattern that names them (`Db*`, `*NodeCount`). */
export interface FieldGroup { pattern: string; fields: string[] }

/** `DbRetainOnDelete` → `['Db', 'Retain', 'On', 'Delete']`; `VpcCIDR` → `['Vpc', 'CIDR']`; `db_host` → `['db', 'host']`. */
function words(name: string): string[] {
  return name.split('_').flatMap((part) => part.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+/g) ?? []).filter(Boolean);
}

/** Puts each name under its key, keeping only keys two or more names share. */
function sharedKeys(names: readonly string[], keyOf: (w: string[]) => string | null): Map<string, string[]> {
  const byKey = new Map<string, string[]>();
  for (const name of names) {
    const key = keyOf(words(name));
    if (key) byKey.set(key, [...(byKey.get(key) ?? []), name]);
  }
  for (const [key, members] of byKey) if (members.length < 2) byKey.delete(key);
  return byKey;
}

/**
 * The groups among `names`, biggest first: fields sharing a leading word, then,
 * among the rest, fields sharing their last two or more words. A one-word
 * suffix (`…Name`, `…ID`) says what a value is, not what it belongs to, so it
 * does not group.
 * @param names - The field names, in declaration order.
 * @returns The groups; empty when no two fields share such a word.
 */
export function fieldGroups(names: readonly string[]): FieldGroup[] {
  const groups: FieldGroup[] = [];
  const leading = sharedKeys(names, (w) => (w.length >= 2 ? w[0] : null));
  for (const [word, fields] of leading) groups.push({ pattern: `${word}*`, fields });
  const grouped = new Set(groups.flatMap((g) => g.fields));
  const trailing = sharedKeys(names.filter((n) => !grouped.has(n)), (w) => (w.length >= 3 ? w.slice(-2).join('') : null));
  for (const [suffix, fields] of trailing) groups.push({ pattern: `*${suffix}`, fields });
  return groups.sort((a, b) => b.fields.length - a.fields.length);
}
