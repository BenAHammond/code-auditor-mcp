/**
 * Groups of a type's field names that share a word, as candidates for splitting
 * an oversized struct: `DbInstance`, `DbRetainOnDelete` share the leading word
 * `Db`; `MinNodeCount`, `MaxNodeCount` share the trailing words `NodeCount`.
 * Pure: names in, groups out.
 */

/** A set of fields that share a word, and the pattern that names them (`Db*`, `*NodeCount`). */
import { pushTo } from './collections.js';
/**
 * A set of field or method names that share a naming pattern (a common word), as
 * `fieldGroups` and `methodGroups` cluster them.
 */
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
    if (key) pushTo(byKey, key, name);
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

/** Fewest methods a name group must hold to be named as a class to split out. */
const MIN_METHOD_GROUP = 3;

/** Words that qualify the word after them (`orWhere` is a kind of `where`, `onNotIn` of `onIn`), never a subject. */
const CONNECTIVES = new Set(['or', 'and', 'not']);

/** A method name's words with connectives dropped: `orWhereNotIn` → where, in. */
function subjectWords(name: string): string[] {
  const w = words(name);
  const kept = w.filter((x) => !CONNECTIVES.has(x.toLowerCase()));
  return kept.length > 0 ? kept : w;
}

/**
 * Groups of a class's method names that share a word, as classes to split out
 * of an oversized one: `httpDaily`, `httpWeekly`, `httpMonthly` share `http`.
 * Connectives are skipped (`orWhere` groups with `where`, `onNotIn` with `onIn`). When one
 * leading word covers most methods it is a verb (`get…`, `list…`), not a
 * subject, so the second word groups instead. Only groups of three or more
 * are kept.
 * @param names - The method names.
 * @returns The groups, biggest first; empty when no word groups three methods.
 */
export function methodGroups(names: readonly string[]): FieldGroup[] {
  const byWord = (index: number): FieldGroup[] => {
    const byKey = new Map<string, string[]>();
    for (const name of names) {
      const w = subjectWords(name);
      // A one-word name (`where`) joins the group its word names; it has no second word.
      const key = w.length > index ? w[index].toLowerCase() : null;
      if (key) pushTo(byKey, key, name);
    }
    return [...byKey]
      .filter(([, members]) => members.length >= MIN_METHOD_GROUP)
      .map(([key, members]) => ({ pattern: index === 0 ? `${key}*` : `*${key}*`, fields: members }))
      .sort((a, b) => b.fields.length - a.fields.length);
  };
  const leading = byWord(0);
  return leading.length > 0 && leading[0].fields.length * 2 > names.length ? byWord(1) : leading;
}
