/**
 * JSON Pointer (RFC 6901) spelling for a path into a JSON value.
 */
/**
 * A JSON Pointer (RFC 6901) for a path of keys and indices: `[]` is `""`,
 * `['servers', 0, 'port']` is `/servers/0/port`.
 *
 * @param segs - The keys and indices from the root.
 * @returns The pointer, with `~` and `/` in keys escaped.
 */
export function jsonPointer(segs: readonly (string | number)[]): string {
  return segs.map((s) => `/${String(s).replace(/~/g, '~0').replace(/\//g, '~1')}`).join('');
}
