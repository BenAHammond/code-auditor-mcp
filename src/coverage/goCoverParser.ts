/**
 * Go cover-profile parser (`go test -coverprofile=cover.out`).
 *
 * The format is a `mode: set|count|atomic` header, then one line per block:
 * `import/path/file.go:startLine.startCol,endLine.endCol numStmts count`.
 * Paths are module-qualified, so they are mapped to repository paths with the
 * module path from `go.mod`.
 */

/**
 * One block from a Go cover profile: a file's line range and its execution count, as
 * `parseGoCover` returns it.
 */
export interface GoCoverBlock {
  /** The module-qualified file path as the profile names it. */
  file: string;
  startLine: number;
  endLine: number;
  count: number;
}

/** A profile line that does not parse; the import keeps nothing from the profile. */
export class GoCoverParseError extends Error {
  /**
   * @param lineNumber - The 1-based line of the profile that failed to parse.
   * @param text - That line's text.
   */
  constructor(readonly lineNumber: number, readonly text: string) {
    super(`Malformed Go cover profile at line ${lineNumber}: ${text}`);
  }
}

const MODE_LINE = /^mode:\s*(set|count|atomic)\s*$/;
const BLOCK_LINE = /^(.+\.go):(\d+)\.(\d+),(\d+)\.(\d+) (\d+) (\d+)$/;

/**
 * @param content - The coverage file's text.
 * @returns True when the text is a Go cover profile (its first line is the mode header).
 */
export function isGoCoverProfile(content: string): boolean {
  return /^mode:\s/.test(content.trimStart());
}

/**
 * Parse a Go cover profile. Throws {@link GoCoverParseError} naming the first
 * malformed line, so a damaged profile imports nothing rather than a partial set.
 * @param content - The profile's text.
 * @returns One block per profile line, in file order.
 */
export function parseGoCover(content: string): GoCoverBlock[] {
  const lines = content.split('\n');
  const blocks: GoCoverBlock[] = [];
  let sawMode = false;
  lines.forEach((raw, i) => {
    const text = raw.trim();
    if (text === '') return;
    if (!sawMode) {
      if (!MODE_LINE.test(text)) throw new GoCoverParseError(i + 1, text);
      sawMode = true;
      return;
    }
    // `go test ./...` concatenates per-package profiles, repeating the header.
    if (MODE_LINE.test(text)) return;
    const m = BLOCK_LINE.exec(text);
    if (!m) throw new GoCoverParseError(i + 1, text);
    const startLine = Number(m[2]);
    const endLine = Number(m[4]);
    if (endLine < startLine) throw new GoCoverParseError(i + 1, text);
    blocks.push({ file: m[1], startLine, endLine, count: Number(m[7]) });
  });
  return blocks;
}

/**
 * @param goMod - The text of a go.mod file.
 * @returns The `module` path it declares, or null.
 */
export function goModulePath(goMod: string): string | null {
  const m = /^\s*module\s+("?)([^\s"]+)\1\s*$/m.exec(goMod);
  return m ? m[2] : null;
}

/**
 * @param file - A module-qualified path from a profile.
 * @param modulePath - The repository's module path, or null when it has no go.mod.
 * @returns The path relative to the repository (unchanged when outside the module).
 */
export function goCoverRepoPath(file: string, modulePath: string | null): string {
  if (modulePath && file.startsWith(`${modulePath}/`)) return file.slice(modulePath.length + 1);
  return file;
}

/**
 * Flatten blocks to repository path → executed line numbers. A block run at
 * least once marks every line it spans; a block never run marks none, so a
 * function whose opening block has count 0 reads as uncovered.
 * @param blocks - The parsed profile blocks.
 * @param modulePath - The repository's module path, or null.
 * @returns Repository-relative path → the line numbers executed at least once.
 */
export function goCoverToLineCoverage(
  blocks: GoCoverBlock[],
  modulePath: string | null,
): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  for (const b of blocks) {
    const file = goCoverRepoPath(b.file, modulePath);
    let lines = map.get(file);
    if (!lines) {
      lines = new Set();
      map.set(file, lines);
    }
    if (b.count > 0) for (let l = b.startLine; l <= b.endLine; l++) lines.add(l);
  }
  return map;
}
