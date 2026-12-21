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

/**
 * A file's path relative to a root directory: the part after `root/` when the
 * file lies under it, otherwise the path unchanged.
 *
 * @param root - The root directory, forward-slash, with or without a trailing `/`.
 * @param file - A forward-slash file path.
 * @returns The path below `root`, or `file` when it is not under `root`.
 */
export function pathBelow(root: string | undefined, file: string): string {
  if (!root) return file;
  const prefix = root.endsWith('/') ? root : `${root}/`;
  return file.startsWith(prefix) ? file.slice(prefix.length) : file;
}
