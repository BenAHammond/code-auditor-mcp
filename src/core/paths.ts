/**
 * Path arithmetic over forward-slash file paths, with no runtime library, so
 * core logic that groups files by directory stays portable.
 */

/**
 * The directory part of a file path, as POSIX `dirname` gives it for a file
 * path: everything before the last `/`, `/` for a file at the root, and `.`
 * for a bare file name.
 *
 * @param file - A forward-slash file path.
 * @returns Its directory.
 */
export function parentDirectory(file: string): string {
  const i = file.lastIndexOf('/');
  if (i < 0) return '.';
  if (i === 0) return '/';
  return file.slice(0, i);
}
