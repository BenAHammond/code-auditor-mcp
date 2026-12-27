/**
 * Small collection helpers shared across rules and readers.
 */

/**
 * Append a value to the list a map holds under a key, starting the list when
 * the key is new.
 *
 * @param map - The map of lists.
 * @param key - The key to append under.
 * @param value - The value to append.
 */
export function pushTo<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
