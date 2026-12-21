/**
 * The package (cluster) a Go file belongs to: Go's package is its directory.
 */

/**
 * @param file - The file path.
 * @returns The file's directory name (or `main` at the root).
 */
export function goPackageOf(file: string): string {
  const parts = file.split('/');
  return parts[parts.length - 2] || 'main';
}
