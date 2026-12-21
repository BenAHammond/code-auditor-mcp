/**
 * The package (cluster) a TypeScript/JavaScript file belongs to, by common
 * layout: the directory under `src/` (`src/billing/x.ts` → `billing`), else
 * the file's own directory, else `root`.
 */

/**
 * @param file - The file path.
 * @returns The cluster name the coupling rules group the file's nodes by.
 */
export function typeScriptPackageOf(file: string): string {
  const parts = file.split('/');
  if (parts.includes('src')) return parts[parts.indexOf('src') + 1] || 'src';
  return parts[parts.length - 2] || 'root';
}
