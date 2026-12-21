/**
 * Which files can hold JSX: the JSX extensions always, and a plain `.js` file
 * when it uses React (JSX in `.js` is a React-toolchain convention).
 */

/**
 * Whether a file can hold JSX.
 *
 * @param filePath - The file path.
 * @param usesReact - Whether the file (or its project) uses React.
 * @returns True for `.tsx`/`.jsx`, or `.js` that uses React.
 */
export function mayHoldJsx(filePath: string, usesReact: boolean): boolean {
  return filePath.endsWith('.tsx') || filePath.endsWith('.jsx') || (filePath.endsWith('.js') && usesReact);
}
