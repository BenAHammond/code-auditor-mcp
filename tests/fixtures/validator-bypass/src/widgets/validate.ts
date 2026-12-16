/** Rejects an empty widget name. */
export function validate(name: string): void {
  if (name.length === 0) throw new Error('name is required');
}
