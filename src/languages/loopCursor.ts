/**
 * Does a loop advance from the whole of a fetched result? A paging loop takes
 * its next cursor from the page's last row (`after = page[len(page)-1].ID`), its
 * size (`offset += rows.length`) or all of it (`level = children.map(…)`). A loop
 * that takes only the first row (`id = org[0].parentId`) walks a chain one row
 * per pass, which is per-item, not per-page.
 */

/** Removes every `x[0]` from `text`. */
function withoutFirstRow(text: string, name: string): string {
  const escaped = name.replace(/[.$]/g, '\\$&');
  return text.replace(new RegExp(`(?<![\\w.$])${escaped}\\s*\\[\\s*0\\s*\\]`, 'g'), '');
}

/**
 * True when one of the assignments' right-hand sides reads `name` other than
 * through its first element.
 * @param rightHandSides - The source text of each assignment's value in the loop body.
 * @param name - The fetched result the loop tests for emptiness.
 * @returns Whether the loop advances from the whole result.
 */
export function advancesFromWholeResult(rightHandSides: readonly string[], name: string): boolean {
  const mention = new RegExp(`(?<![\\w.$])${name.replace(/[.$]/g, '\\$&')}(?![\\w$])`);
  return rightHandSides.some((rhs) => mention.test(withoutFirstRow(rhs, name)));
}
