/**
 * The base name of a type reference, without pointer or type arguments:
 * `*Store` → `Store`, `Box[T]` → `Box`, `Map<K, V>` → `Map`, `Store` → `Store`.
 *
 * Used wherever a method's receiver/owner type is matched to the type that
 * declares it, independent of language.
 */
export function baseTypeName(name: string): string {
  return name.replace(/^\*+/, '').replace(/[[<].*$/, '').trim();
}
