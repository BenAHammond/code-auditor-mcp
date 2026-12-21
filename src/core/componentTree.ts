/**
 * Which components each component renders: the dependency edges of a React
 * component tree, from per-file component scans.
 */

/** What building the tree reads from one file's component scan. */
export interface ComponentTreeInput {
  readonly filePath: string;
  readonly components: readonly { readonly name: string; readonly jsxElements?: readonly string[] }[];
  readonly imports: readonly { readonly name: string }[];
}

/**
 * Create a component dependency tree from scan results.
 *
 * @param scanResults - Scan results whose component JSX usage defines the edges.
 * @returns Map of component name to the set of imported component names it uses.
 */
export function buildComponentTree(scanResults: readonly ComponentTreeInput[]): Map<string, Set<string>> {
  const tree = new Map<string, Set<string>>();
  for (const result of scanResults) {
    for (const component of result.components) {
      const dependencies = new Set<string>();
      for (const element of component.jsxElements ?? []) {
        // An HTML element (lower-case first letter) is not a component.
        if (element[0] === element[0].toLowerCase()) continue;
        if (result.imports.some((imp) => imp.name === element)) dependencies.add(element);
      }
      tree.set(component.name, dependencies);
    }
  }
  return tree;
}
