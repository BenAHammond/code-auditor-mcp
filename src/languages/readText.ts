import { readFileSync } from 'fs';

/**
 * Whether a filesystem error means the path is not there (no such file, or a
 * parent is not a directory): the expected miss when probing for an optional
 * file. Any other failure (permissions, I/O) is not a miss.
 *
 * @param err - The caught error.
 * @returns True when the path does not exist.
 */
export function isAbsent(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Reads a file.
 * @param p - The file's path.
 * @returns Its text, or null when there is no file there: the path is missing,
 *   or is a directory (a module specifier probed without its extension, such as
 *   `src/types` beside `src/types.ts`).
 * @throws When a file exists but cannot be read (permissions, I/O).
 */
export function readText(p: string): string | null {
  try {
    return readFileSync(p, 'utf8');
  } catch (err) {
    if (isAbsent(err) || (err as NodeJS.ErrnoException | undefined)?.code === 'EISDIR') return null;
    throw err;
  }
}
