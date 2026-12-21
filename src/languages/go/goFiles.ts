/**
 * Which files the go tool compiles: a `.go` source file, and among those the
 * ones it compiles only for tests (`_test.go`). Go's own definitions, so the
 * phase's Go strategies ask here instead of spelling the suffixes.
 */

/**
 * @param file - A file path or name.
 * @returns Whether the go tool compiles it (a `.go` file, tests included).
 */
export function isGoSourceFile(file: string): boolean {
  return file.endsWith('.go');
}

/**
 * @param file - A file path or name.
 * @returns Whether the go tool compiles it only for tests.
 */
export function isGoTestFile(file: string): boolean {
  return file.endsWith('_test.go');
}
