/**
 * File Discovery Utilities
 * Provides functionality for discovering and filtering files for analysis
 * 
 * Supports TypeScript, JavaScript, and JSX/TSX files with configurable
 * include/exclude patterns
 */

import { promises as fs } from 'fs';
import { runGit } from '../git.js';
import path from 'path';
import picomatch from 'picomatch';
import type { FileAccounting } from '../services/fileAccounting.js';
import { LanguageRegistry } from '../languages/LanguageRegistry.js';
import { GLOB_OPTIONS, toPosixPath } from './globMatch.js';

/**
 * Spec 44 — the excluded-directory split. The two halves of the default
 * exclusion set behave differently under file accounting:
 *
 * - **Infra** dirs are toolchain artifacts (never source). They are pruned
 *   silently and recorded only as an aggregate `infraPruned` line, because
 *   enumerating `node_modules` per-file is impossible at scale.
 * - **Content** dirs (docs, specs, tmp, …) are small and genuinely "source the
 *   user might have meant to include". They are enumerated per-file and each
 *   file is recorded `dropped: directory pruned` — which is what makes an
 *   `.mdx` under `docs/` appear in the report instead of vanishing.
 */
export const DEFAULT_EXCLUDED_INFRA_DIRS = [
  'node_modules',
  '.next',
  'dist',
  'build',
  '.git',
  'coverage',
  '.turbo',
  'out',
  '.cache',
  '.vscode',
  '.idea',
  // Legacy index dir (CodeIndexDB) from older versions. Kept excluded so
  // pre-existing installs are never re-scanned (Bug #3). The current default
  // is a user-level OS cache, outside the project tree (see dataPaths.ts).
  '.code-index',
];

/**
 * Documentation, specs, and backups — rarely contain production source code,
 * but enumerated per-file under accounting so they are reported, not silent.
 */
export const DEFAULT_EXCLUDED_CONTENT_DIRS = [
  'tmp',
  'temp',
  'docs',
  'specs',
  'backup',
  'backups',
];

/** Backward-compatible union — still the default `excludeDirs` for discovery. */
export const DEFAULT_EXCLUDED_DIRS = [
  ...DEFAULT_EXCLUDED_INFRA_DIRS,
  ...DEFAULT_EXCLUDED_CONTENT_DIRS,
];

/**
 * Spec 45 R1 — the per-entry anchoring choice. Each directory basename in
 * `DEFAULT_EXCLUDED_DIRS` is either *any-depth* or *root-anchored* depending on
 * whether the name is an unambiguous toolchain/transient marker (never a source
 * route) or an ambiguous one (could be user source when nested).
 *
 * ANY-DEPTH (13 entries) — toolchain artifacts wherever they appear; nested
 * occurrences are never source, so they are excluded at every depth below the
 * scan root:
 *
 *   - `node_modules` — package deps; monorepo workspaces are still deps.
 *   - `.git` — VCS metadata; submodules are still VCS.
 *   - `.next` — Next.js build output (reserved name).
 *   - `dist`, `out` — build/export output.
 *   - `coverage` — test coverage report.
 *   - `.turbo` — Turborepo cache.
 *   - `.cache` — cache (recall's `scripts/.cache` holds generated build JSON).
 *   - `.vscode`, `.idea` — editor state.
 *   - `.code-index` — legacy index dir (Bug #3); a prior scoped run can leave
 *     `src/agents/.code-index` nested. Current default is a user-level OS cache.
 *   - `tmp`, `temp` — transient (recall's `scripts/.wrangler/tmp` is Wrangler
 *     build cache; never source).
 *
 * ROOT-ANCHORED (5 entries) — ambiguous: they can be a real file-router route
 * or user source when nested under `src/`, so they are excluded only as the
 * first component below the scan root. File-based routers (Astro, Next,
 * SvelteKit, Nuxt) make `src/pages/docs/…` and `src/pages/…/build/…` real
 * routes:
 *
 *   - `build` — a nested `src/pages/…/build/…` dir is a route; root `build` is
 *     build output.
 *   - `docs` — `src/pages/docs/…` is a route (recall's two R1 source files);
 *     root `docs` is documentation.
 *   - `specs`, `backup`, `backups` — can be in-repo source.
 */
export const DEFAULT_EXCLUDED_ANY_DEPTH_DIRS = new Set([
  'node_modules',
  '.git',
  '.next',
  'dist',
  'out',
  'coverage',
  '.turbo',
  '.cache',
  '.vscode',
  '.idea',
  '.code-index',
  'tmp',
  'temp',
]);

/**
 * Basenames the tool itself writes into the project, which must never be
 * re-discovered as source on a subsequent run (Bug #3 — "exclude the tool's
 * own output from discovery"). The `audit` command writes `audit-report.<ext>`
 * next to (or under) the project root; its content embeds raw source snippets
 * (e.g. `error_class = 'zombie-capped'`) that would otherwise leak class-usage
 * false positives back into the index.
 */
export const DEFAULT_EXCLUDED_FILES = new Set([
  'audit-report.json',
  'audit-report.html',
  'audit-report.csv',
  'audit-report.sarif',
]);

// Supported file extensions
/** TypeScript source extensions. */
export const TYPESCRIPT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'];
/** JavaScript source extensions. */
export const JAVASCRIPT_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs'];
/** JSON data extensions. */
export const JSON_EXTENSIONS = ['.json'];
/** Go source extensions. */
export const GO_EXTENSIONS = ['.go'];
/** Lua source extensions. */
export const LUA_EXTENSIONS = ['.lua'];

/** True when `filePath` is a Lua source file (by extension). */
export function isLuaPath(filePath: string): boolean {
  return LUA_EXTENSIONS.some((ext) => filePath.endsWith(ext));
}

/** Stylesheet extensions the styles extractors read. */
export const CSS_EXTENSIONS = ['.css', '.scss'];
/**
 * Markup extensions that carry `<style>` blocks (Spec 42 R1). Discovered so the
 * style indexer can extract their embedded stylesheets; the pipeline itself has
 * no language adapter for them, so they are consumed only by syncStyleIndex.
 */
export const MARKUP_EXTENSIONS = ['.astro', '.vue', '.svelte'];
/**
 * Markup/component extensions the style extractor reads (embedded <style> blocks
 * and class attributes). This is the single source of truth for the extractor's
 * markup dispatch — the gates in styleIndexer.ts and the dispatch in
 * styleExtractor.ts derive from it so a newly supported dialect is handled
 * everywhere at once instead of silently dropped from one list. `.html` is
 * included because scoped runs may pass HTML files, even though `.html` is NOT
 * discovered by default (recall-protocol's ~11,928 spec-dump `.html` files would
 * blow up a full audit).
 */
export const STYLE_MARKUP_EXTENSIONS = ['.html', ...MARKUP_EXTENSIONS];
/**
 * Dialects the style indexer cannot yet read (Sass/SCSS indented syntax, Less,
 * Stylus). Not discovered as source — the indexer records them as *unread*
 * stylesheet sources (Spec 42 R2) so undefined-class never asserts on a class
 * that could be defined in one of these.
 */
export const UNREAD_STYLE_EXTENSIONS = ['.less', '.styl', '.sass'];
/**
 * Raw-source extensions — no tree-sitter grammar, included for visitors that
 * read sourceCode directly (e.g. SQL migrations, TOML config, Prisma schemas)
 */
export const SQL_EXTENSIONS = ['.sql'];
/** TOML config extensions, read as raw text. */
export const TOML_EXTENSIONS = ['.toml'];
/** Prisma schema extensions, read as raw text. */
export const PRISMA_EXTENSIONS = ['.prisma'];
/** Dotenv files, read as raw text. They are named, not extended (`.env`,
 *  `.env.test`, `prod.env`), so `sourceExtensionOf` maps those names here. */
export const ENV_EXTENSIONS = ['.env'];
/** Every extension read as raw text with no language adapter: SQL, TOML, Prisma and dotenv. */
export const RAW_EXTENSIONS = [...SQL_EXTENSIONS, ...TOML_EXTENSIONS, ...PRISMA_EXTENSIONS, ...ENV_EXTENSIONS];

/** Include globs for the dotenv names `isEnvFileName` accepts, which a
 *  `**\/*<ext>` glob cannot express (`.env.test` does not end in `.env`). */
export const ENV_FILE_GLOBS = ['**/.env', '**/.env.*', '**/*.env'];

/**
 * Is this file name a dotenv file: `.env`, `.env.<anything>`, or `<name>.env`?
 *
 * @param fileName A base name, not a path.
 * @returns True for a dotenv file name.
 */
export function isEnvFileName(fileName: string): boolean {
  return fileName === '.env' || fileName.startsWith('.env.') || (fileName.endsWith('.env') && fileName.length > 4);
}

/**
 * The extension a file is discovered and dispatched by. Its `path.extname`,
 * except that a dotenv file is `.env` whatever its suffix: `.env.test` would
 * otherwise read as `.test`, and `.env` as no extension at all.
 *
 * @param filePath A path or base name.
 * @returns The source extension, or '' when there is none.
 */
export function sourceExtensionOf(filePath: string): string {
  const base = path.basename(filePath);
  return isEnvFileName(base) ? '.env' : path.extname(base);
}
/**
 * NOTE: .html is deliberately NOT here — recall-protocol has ~11,928 .html
 * files (spec dumps) and reading them all would blow up the audit. Markup
 * extensions are added because they are real component files with styles.
 */
export const ALL_EXTENSIONS = [...TYPESCRIPT_EXTENSIONS, ...JAVASCRIPT_EXTENSIONS, ...JSON_EXTENSIONS, ...GO_EXTENSIONS, ...LUA_EXTENSIONS, ...CSS_EXTENSIONS, ...RAW_EXTENSIONS, ...MARKUP_EXTENSIONS];
/**
 * Every extension the analysis layer understands as source — the language
 * registry's adapter union plus the raw and style-markup extensions no adapter
 * owns but the pipeline reads directly. Single source of truth for the style
 * extractor's "loud" default branch: an extension that reaches it unhandled is
 * recorded as an unread source (Spec 42 R2) *only* when it is NOT in this set,
 * so a genuinely unknown dialect (`.mdx`, `.md`, …) surfaces instead of a silent
 * zero while legitimate non-style source and `.css`/`.scss` (handled by the AST
 * pipeline) stay silent. Registry-driven: a parser registered with an adapter is
 * in scope here without a second edit to any extension list. Computed fresh each
 * call so it always reflects the current registry (and a caller that runs before
 * `initializeLanguages()` cannot cache an empty adapter union).
 *
 * @returns the adapter-union source extensions plus raw and style-markup, as a set.
 */
export function getSourceExtensions(): ReadonlySet<string> {
  return new Set<string>([
    ...LanguageRegistry.getInstance().getSupportedExtensions(),
    ...RAW_EXTENSIONS,
    ...STYLE_MARKUP_EXTENSIONS,
  ]);
}

/**
 * Single source of truth for extension → language-id mapping. Both the audit
 * pipeline (`pipelineAdapters.ts`) and the index/scan path (`functionScanner.ts`)
 * used to carry their own private copies; the index copy dropped `.go` (and the
 * `.mts`/`.cts`/`.mjs`/`.cjs` variants) and silently handed Go files a language
 * of `unknown`. Consolidating to one function means a language is either mapped
 * here for everyone or not at all — it cannot be forgotten in one call path.
 *
 * Reads the language registry rather than a hand-maintained extension list, so a
 * newly registered adapter (`.json`, `.css`, …) is mapped without a second edit
 * here. The adapter's `getLanguageId` wins over its `name` when the two differ
 * (the TypeScript adapter serves both `.ts` and `.js`, which index as
 * `typescript` and `javascript` respectively).
 *
 * @param filePath - The file path whose extension determines the language.
 * @returns The language id, or 'unknown' for extensions no adapter claims.
 */
export function getLanguageFromPath(filePath: string): string {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile(filePath);
  if (!adapter) return 'unknown';
  return adapter.getLanguageId?.(filePath) ?? adapter.name;
}

export interface FileDiscoveryOptions {
  extensions?: string[];
  excludeDirs?: string[];
  includePaths?: string[];
  excludePaths?: string[];
  followSymlinks?: boolean;
  /**
   * Opt-in callback fired for every file whose extension is not in the
   * discovery `extensions` set (Spec 43 R5 follow-up). Lets a caller aggregate
   * the "what isn't being analyzed here" list so it can surface in the report
   * instead of vanishing silently at discovery. Extensionless files (`''`) are
   * not reported. Files inside `excludeDirs` are never walked, so they are never
   * reported here — directory exclusion is a separate, documented concern from
   * extension filtering.
   */
  onSkippedExtension?: (ext: string, filePath: string) => void;
  /**
   * Spec 44 — the file-accounting accumulator. When set, discovery records:
   * `directory pruned` drops for every file under a *content* exclude dir,
   * `extension not known` drops for skipped extensions, an aggregate
   * `infraPruned` line per *infra* exclude dir, `directory pruned` drops for
   * `excludePaths` matches (rule = the glob), and `recordTouched` for every
   * candidate that survives filtering. Without it, discovery is a pure
   * enumerator (unchanged behavior).
   */
  fileAccounting?: FileAccounting;
}

/**
 * Classify a path against the excluded-directory split (Spec 44 + Spec 45 R1).
 *
 * Only checks directory components *below* the scan root to avoid false
 * matches against filesystem roots like /tmp or /temp. A component that is a
 * default *infra* dir prunes silently (aggregate); every other excluded
 * component — default *content* dirs and any user-supplied dir — is enumerated
 * per-file so nothing is silently dropped.
 *
 * Spec 45 R1: a basename matches only as the *first* component below the scan
 * root, unless it is one of the `DEFAULT_EXCLUDED_ANY_DEPTH_DIRS` entries
 * (unambiguous toolchain/transient names — see the per-entry list on that
 * constant), which match at any depth. This keeps `src/pages/docs/…` and
 * `src/pages/…/build/…` as source instead of silently pruning them, while still
 * pruning nested `node_modules`, `.cache`, `.code-index`, and `tmp`.
 */
function classifyExcludedDir(
  filePath: string,
  excludeDirs: string[],
  scanRoot: string
): { kind: 'infra' | 'content'; dir: string } | null {
  // Get the relative path below scanRoot
  const relPath = path.relative(scanRoot, filePath);
  // If the path is outside scanRoot (shouldn't happen), don't exclude
  if (relPath.startsWith('..')) return null;
  const parts = relPath.split(path.sep);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!excludeDirs.includes(part)) continue;
    // Root-anchored entries match only at the first component; any-depth
    // entries (`node_modules`, `.git`) match anywhere below the scan root.
    if (i !== 0 && !DEFAULT_EXCLUDED_ANY_DEPTH_DIRS.has(part)) continue;
    if (DEFAULT_EXCLUDED_INFRA_DIRS.includes(part)) return { kind: 'infra', dir: part };
    return { kind: 'content', dir: part };
  }
  return null;
}

/**
 * Recursively list every file under a directory, any extension. Used only for
 * *content* exclude dirs (small, enumerated per-file under accounting).
 */
async function enumerateAllFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        out.push(...(await enumerateAllFiles(fullPath)));
      } else if (entry.isFile()) {
        out.push(fullPath);
      }
    }
  } catch {
    // Unreadable subtree — skip (mirrors the walk's EACCES tolerance).
  }
  return out;
}

/**
 * Spec 58 — .gitignore-aware discovery.
 *
 * A git repository has *disowned* some files via `.gitignore`; the analyzer must
 * not treat those as source. `corpus-expansion/` (~28k files) is the canonical
 * case: gitignored by the repo, but the raw walk below descended into it and the
 * diff-scoped `changed` gate paid a full-tree walk (and read all 28k files) on
 * every invocation.
 *
 * The index is the set of paths `git ls-files` reports as ignored. Delegating to
 * git (rather than re-parsing `.gitignore` by hand) inherits every gitignore
 * feature for free — nested `.gitignore`, `!` negation, `core.excludesFile`,
 * `.git/info/exclude` — and `--directory` collapses a wholly-ignored tree into a
 * single `corpus-expansion/` entry, which is what lets the walk prune *before*
 * descending into it. Returns null when git is unavailable or `scanRoot` is not
 * inside a work tree, signalling the walk to fall back to its raw behavior.
 */
interface GitIgnoreIndex {
  /** Normalized (POSIX) relative directory prefixes that are wholly ignored. */
  dirs: string[];
  /** Normalized (POSIX) relative paths of individually-ignored files. */
  files: Set<string>;
}

function loadGitIgnoreIndex(scanRoot: string): GitIgnoreIndex | null {
  try {
    const stdout = runGit(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], { cwd: scanRoot });
    const dirs: string[] = [];
    const files = new Set<string>();
    // `-z` NUL-separates; `--directory` emits a wholly-ignored dir with a
    // trailing slash. git always uses `/` separators regardless of platform.
    for (const entry of stdout.split('\0')) {
      const rel = entry.trim();
      if (!rel) continue;
      if (rel.endsWith('/')) {
        dirs.push(rel.slice(0, -1));
      } else {
        files.add(rel);
      }
    }
    return { dirs, files };
  } catch {
    return null;
  }
}

/**
 * Process-level cache of the ignored-path index, keyed by resolved scan root.
 * The `changed` gate invokes discovery several times in one short-lived process;
 * without this each call would re-spawn `git ls-files`. A long-lived server
 * reuses the cached index for the lifetime of the process — acceptable, because
 * a `.gitignore` edit mid-process is rare and the worst case is a stale prune on
 * the next discovery, not a corrupt result.
 */
const gitIgnoreCache = new Map<string, GitIgnoreIndex | null>();

function gitIgnoreIndexFor(scanRoot: string): GitIgnoreIndex | null {
  const key = path.resolve(scanRoot);
  if (!gitIgnoreCache.has(key)) {
    gitIgnoreCache.set(key, loadGitIgnoreIndex(key));
  }
  return gitIgnoreCache.get(key)!;
}

/** True when a relative path (or one of its ancestor dirs) is git-ignored. */
function isIgnoredByGit(relPath: string, index: GitIgnoreIndex): boolean {
  const normalized = relPath.split(path.sep).join('/');
  if (index.files.has(normalized)) return true;
  for (const dir of index.dirs) {
    if (normalized === dir || normalized.startsWith(dir + '/')) return true;
  }
  return false;
}

/**
 * True when `dir` is its own git repository (contains a `.git` — a directory
 * for a normal repo, or a file for a submodule/worktree). A nested repo is a
 * discovery boundary: its own `.gitignore` governs what inside it is disowned,
 * not the outer repo's. The outer repo's `git ls-files --directory` does not
 * report a directory that contains a nested repo (git stops descending at the
 * boundary), so without recomputing here the walk would plunge into a nested
 * repo's gitignored clones and read foreign files.
 */
async function isGitRepoDir(dir: string): Promise<boolean> {
  try {
    await fs.access(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Recursively find files matching criteria
 */
async function findFilesRecursive(
  dir: string,
  options: {
    extensions: string[];
    excludeDirs: string[];
    pattern?: RegExp;
    scanRoot: string;
    /** The root the `gitIgnore` index was computed from (defaults to `scanRoot`). */
    gitRoot?: string;
    onSkippedExtension?: (ext: string, filePath: string) => void;
    fileAccounting?: FileAccounting;
    gitIgnore?: GitIgnoreIndex | null;
  }
): Promise<string[]> {
  const results: string[] = [];

  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);

      // Spec 58 — prune gitignored paths before the excludeDirs classification,
      // silently (like an infra dir): a disowned file is never source, and a
      // gitignored directory is pruned without descending into (or accounting
      // per-file) its contents. `null` (not a git repo) falls through to the
      // raw walk below.
      if (options.gitIgnore) {
        const gitRoot = options.gitRoot ?? options.scanRoot;
        const rel = path.relative(gitRoot, fullPath);
        if (!rel.startsWith('..') && isIgnoredByGit(rel, options.gitIgnore)) {
          continue;
        }
      }

      const excl = classifyExcludedDir(fullPath, options.excludeDirs, options.scanRoot);
      if (excl) {
        const rule = DEFAULT_EXCLUDED_DIRS.includes(excl.dir) ? 'DEFAULT_EXCLUDED_DIRS' : 'excludeDirs';
        if (excl.kind === 'infra') {
          // Aggregate — never per-file (node_modules is not enumerable at scale).
          options.fileAccounting?.recordInfraPruned(excl.dir, rule);
        } else if (entry.isDirectory() && options.fileAccounting) {
          // Content dir — enumerated per-file, each dropped: directory pruned.
          // This is what makes `.mdx` under `docs/` appear (Spec 44 acceptance 5).
          const contentFiles = await enumerateAllFiles(fullPath);
          for (const f of contentFiles) {
            options.fileAccounting.recordDropped('directory pruned', f, { directory: excl.dir, rule });
          }
        }
        continue;
      }

      if (entry.isDirectory()) {
        // Nested git repository boundary — recompute the gitignore index at the
        // nested repo's own root. `git ls-files` run from the outer scan root
        // walks UP to the nearest enclosing repo toplevel and applies *that*
        // repo's ignore rules, missing this nested repo's `.gitignore` (e.g. a
        // gitignored corpus clone). Recomputing here makes the nested repo's own
        // rules apply before descending. `scanRoot` stays the original root so
        // exclude-dir anchoring is unaffected; only the gitignore pair moves.
        const nestedRoot = (await isGitRepoDir(fullPath)) ? fullPath : null;
        const subOptions = nestedRoot
          ? { ...options, gitRoot: nestedRoot, gitIgnore: gitIgnoreIndexFor(nestedRoot) }
          : options;
        const subResults = await findFilesRecursive(fullPath, subOptions);
        results.push(...subResults);
      } else if (entry.isFile()) {
        // Skip the tool's own report output by basename (Bug #3).
        if (DEFAULT_EXCLUDED_FILES.has(entry.name)) continue;
        const ext = sourceExtensionOf(entry.name);
        if (options.extensions.includes(ext)) {
          if (!options.pattern || options.pattern.test(entry.name)) {
            results.push(fullPath);
          }
        } else if (ext !== '') {
          // Record the extension discovery skipped so the report can answer
          // "what isn't being analyzed here" (Spec 43 R5 follow-up) rather than
          // silently dropping the file at discovery.
          options.onSkippedExtension?.(ext, fullPath);
          // Spec 44 reason 2 — a file with a known (or unknown) extension that
          // is simply not in the discovery set.
          options.fileAccounting?.recordDropped('extension not known', fullPath, {
            ext,
            kind: getSourceExtensions().has(ext) ? 'known-but-not-discovered' : 'unknown',
          });
        }
      }
    }
  } catch (error) {
    // Silently skip directories we can't read
    if ((error as NodeJS.ErrnoException).code !== 'EACCES') {
      console.error(`Error reading directory ${dir}:`, error);
    }
  }

  return results;
}

/**
 * Find all files matching the given options
 *
 * @param rootDir - The directory to scan recursively.
 * @param options - Discovery options for extensions, exclusions, and filters.
 * @returns The sorted list of matching file paths.
 */
export async function findFiles(
  rootDir: string = process.cwd(),
  options: FileDiscoveryOptions = {}
): Promise<string[]> {
  const extensions = options.extensions || ALL_EXTENSIONS;
  const excludeDirs = options.excludeDirs || DEFAULT_EXCLUDED_DIRS;

  const files = await findFilesRecursive(rootDir, {
    extensions,
    excludeDirs,
    scanRoot: rootDir,
    gitRoot: rootDir,
    gitIgnore: gitIgnoreIndexFor(rootDir),
    ...(options.onSkippedExtension ? { onSkippedExtension: options.onSkippedExtension } : {}),
    ...(options.fileAccounting ? { fileAccounting: options.fileAccounting } : {})
  });

  // Hard bound: discovery must never return a path outside the scan root. The
  // walk is root-anchored and does not follow symlinks, so a result here is
  // belt-and-braces — but a silent escape is worse than a loud refusal, so any
  // path that resolves above the root is dropped and reported rather than
  // widened. This is a refusal, not a file-count cap: the root is the ceiling,
  // and anything above it is an error to surface, never a limit to tune away.
  const resolvedRoot = path.resolve(rootDir);
  const inRoot: string[] = [];
  const escaped: string[] = [];
  for (const f of files) {
    const rel = path.relative(resolvedRoot, path.resolve(f));
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      escaped.push(f);
    } else {
      inRoot.push(f);
    }
  }
  if (escaped.length > 0) {
    console.error(
      `[file-discovery] refusing ${escaped.length} path(s) outside scan root ${resolvedRoot}: ` +
        escaped.slice(0, 5).join(', ') +
        (escaped.length > 5 ? ' …' : '')
    );
  }

  // Apply additional filtering
  const filtered = filterFiles(inRoot, {
    rootDir: resolvedRoot,
    includePaths: options.includePaths,
    excludePaths: options.excludePaths,
    fileAccounting: options.fileAccounting
  });

  // Spec 44 — every candidate that survives discovery filtering is "touched"
  // (it will be classified analyzed/dropped in stage 2). Recording it here —
  // after include/exclude filtering — means a positive-selection `includePaths`
  // narrows the universe instead of producing touched-but-dropped entries.
  if (options.fileAccounting) {
    for (const f of filtered) options.fileAccounting.recordTouched(f);
  }

  // Sort for consistent output
  return filtered.sort();
}

/**
 * Find TypeScript/TSX files
 *
 * @param rootDir - The directory to scan recursively.
 * @param options - Discovery options excluding the extensions override.
 * @returns The sorted list of TypeScript file paths.
 */
export async function findTypeScriptFiles(
  rootDir: string = process.cwd(),
  options: Omit<FileDiscoveryOptions, 'extensions'> = {}
): Promise<string[]> {
  return findFiles(rootDir, {
    ...options,
    extensions: TYPESCRIPT_EXTENSIONS
  });
}

/**
 * Find JavaScript/JSX files
 *
 * @param rootDir - The directory to scan recursively.
 * @param options - Discovery options excluding the extensions override.
 * @returns The sorted list of JavaScript file paths.
 */
export async function findJavaScriptFiles(
  rootDir: string = process.cwd(),
  options: Omit<FileDiscoveryOptions, 'extensions'> = {}
): Promise<string[]> {
  return findFiles(rootDir, {
    ...options,
    extensions: JAVASCRIPT_EXTENSIONS
  });
}

/**
 * Find JSON files
 *
 * @param rootDir - The directory to scan recursively.
 * @param options - Discovery options excluding the extensions override.
 * @returns The sorted list of JSON file paths.
 */
export async function findJsonFiles(
  rootDir: string = process.cwd(),
  options: Omit<FileDiscoveryOptions, 'extensions'> = {}
): Promise<string[]> {
  return findFiles(rootDir, {
    ...options,
    extensions: JSON_EXTENSIONS
  });
}

/**
 * Find files by pattern (e.g., "*.test.ts", "*.spec.tsx")
 *
 * @param rootDir - The directory to scan recursively.
 * @param pattern - The file-name pattern (glob string or RegExp) to match.
 * @param options - Discovery options for extensions, exclusions, and filters.
 * @returns The sorted list of matching file paths.
 */
export async function findFilesByPattern(
  rootDir: string = process.cwd(),
  pattern: string | RegExp,
  options: FileDiscoveryOptions = {}
): Promise<string[]> {
  const extensions = options.extensions || ALL_EXTENSIONS;
  const excludeDirs = options.excludeDirs || DEFAULT_EXCLUDED_DIRS;
  
  // Convert string pattern to RegExp if needed
  const regex = typeof pattern === 'string' 
    ? new RegExp(pattern.replace(/\*/g, '.*'))
    : pattern;
  
  const files = await findFilesRecursive(rootDir, {
    extensions,
    excludeDirs,
    pattern: regex,
    scanRoot: rootDir,
    gitIgnore: gitIgnoreIndexFor(rootDir),
    ...(options.onSkippedExtension ? { onSkippedExtension: options.onSkippedExtension } : {}),
    ...(options.fileAccounting ? { fileAccounting: options.fileAccounting } : {})
  });

  // Apply additional filtering
  const filtered = filterFiles(files, {
    rootDir,
    includePaths: options.includePaths,
    excludePaths: options.excludePaths,
    fileAccounting: options.fileAccounting
  });

  if (options.fileAccounting) {
    for (const f of filtered) options.fileAccounting.recordTouched(f);
  }

  return filtered.sort();
}

/**
 * Filter files by include/exclude patterns
 *
 * Patterns are standard globs, matched with picomatch — the same matcher the
 * config's `pathProfiles` use — so `{a,b}` alternation, `[...]` classes and
 * `**` mean what they mean everywhere else in the config. `dot: true` keeps a
 * dot-directory (`node_modules/.pnpm/…`, a root under `.claude/…`) inside a
 * `**` match, as the previous hand-rolled matcher did.
 *
 * When `rootDir` is given, a pattern is matched against the file's path
 * relative to that root: a relative pattern as written, and an absolute
 * pattern under the root (the loader absolutizes config globs against the
 * project root) with the root prefix stripped literally — so glob-special
 * characters in the root's own path (`My Project (copy)`) are never read as
 * glob syntax. An absolute pattern outside the root is matched against the
 * absolute file path.
 *
 * @param files - The candidate file paths to filter.
 * @param options - Include/exclude patterns, the scan root and optional file accounting.
 * @returns The filtered file list.
 */
export function filterFiles(
  files: string[],
  options: {
    includePaths?: string[];
    excludePaths?: string[];
    rootDir?: string;
    fileAccounting?: FileAccounting;
  } = {}
): string[] {
  let filtered = [...files];
  const root = options.rootDir ? path.resolve(options.rootDir) : undefined;

  // Apply include patterns (positive selection — narrows the universe; a file
  // removed here is simply not "touched", not dropped).
  if (options.includePaths && options.includePaths.length > 0) {
    const include = options.includePaths.map(p => globMatcher(p, root));
    filtered = filtered.filter(file => include.some(m => m(file)));
  }

  // Apply exclude patterns
  if (options.excludePaths && options.excludePaths.length > 0) {
    const exclude = options.excludePaths.map(p => ({ pattern: p, test: globMatcher(p, root) }));
    const kept: string[] = [];
    for (const file of filtered) {
      const matched = exclude.find(m => m.test(file));
      if (matched) {
        // Spec 44 reason 1 — a user `excludePaths` prune, rule = the glob.
        options.fileAccounting?.recordDropped('directory pruned', file, { rule: matched.pattern });
      } else {
        kept.push(file);
      }
    }
    filtered = kept;
  }

  return filtered;
}

const toPosix = toPosixPath;

/**
 * Compile a list of configured globs into one file-path predicate with the
 * exact semantics `filterFiles` applies to `excludePaths` (picomatch,
 * `dot: true`, matched relative to `rootDir` when given — see `filterFiles`).
 * Analyzer-level pattern lists (`analyzerConfigs.dry.excludePatterns`) use
 * this so a glob means one thing everywhere in the config.
 *
 * @param patterns - The configured globs (an empty list matches nothing).
 * @param rootDir - The project root, when known.
 * @returns A predicate that is true when a file matches any pattern.
 */
export function compileGlobList(
  patterns: readonly string[],
  rootDir?: string,
): (file: string) => boolean {
  if (patterns.length === 0) return () => false;
  const root = rootDir ? path.resolve(rootDir) : undefined;
  const matchers = patterns.map(p => globMatcher(p, root));
  return file => matchers.some(m => m(file));
}

/**
 * Compile one include/exclude glob into a file-path predicate (see
 * `filterFiles` for the root-relative rule).
 *
 * @param pattern - The configured glob.
 * @param root - The resolved scan root, when known.
 * @returns A predicate over (absolute or root-relative) file paths.
 */
function globMatcher(pattern: string, root: string | undefined): (file: string) => boolean {
  const opts = GLOB_OPTIONS;
  if (root === undefined) {
    const m = picomatch(toPosix(pattern), opts);
    return file => m(toPosix(file));
  }
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  let relative: string | undefined;
  if (!path.isAbsolute(pattern)) relative = pattern;
  else if (pattern.startsWith(prefix)) relative = pattern.slice(prefix.length);
  if (relative === undefined) {
    const m = picomatch(toPosix(pattern), opts);
    return file => m(toPosix(path.resolve(file)));
  }
  const m = picomatch(toPosix(relative), opts);
  return file => m(toPosix(path.relative(root, path.resolve(file))));
}

/**
 * Get file statistics
 *
 * @param filePath - The file to stat and count lines for.
 * @returns File size, modification time, and line count when readable.
 */
export async function getFileStats(filePath: string): Promise<{
  size: number;
  modified: Date;
  lines?: number;
}> {
  const stats = await fs.stat(filePath);
  
  // Count lines for text files
  let lines: number | undefined;
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    lines = content.split('\n').length;
  } catch {
    // Ignore errors reading file content
  }
  
  return {
    size: stats.size,
    modified: stats.mtime,
    lines
  };
}

/**
 * Check if a file exists and is readable
 *
 * @param filePath - The file path to check.
 * @returns True when the file exists and is readable.
 */
export async function isReadableFile(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath, fs.constants.R_OK);
    const stats = await fs.stat(filePath);
    return stats.isFile();
  } catch {
    return false;
  }
}

/**
 * Alias for findFiles to match expected import
 */
export const discoverFiles = findFiles;

/**
 * Discovery result plus the extensions discovery skipped, aggregated with
 * counts. Surfacing this list makes "what isn't being analyzed here" answerable
 * from the report instead of from a grep (Spec 43 R5 follow-up — the same
 * silent-fallthrough fix applied to `.astro`/`.vue`/`.svelte` at extraction,
 * moved one layer earlier to discovery).
 */
export interface DiscoverFilesDetailedResult {
  files: string[];
  skippedExtensions: Array<{ ext: string; count: number }>;
}

/**
 * Discover files and simultaneously record the extensions discovery skipped.
 * Mirrors `findFiles` (same defaults and filtering), but the returned
 * `skippedExtensions` is aggregated during the recursive walk — before
 * `includePaths`/`excludePaths` filtering — so it reflects the full scan, not
 * just the filtered subset. Sorted by count descending, then extension.
 *
 * @param rootDir - The directory to scan recursively.
 * @param options - Discovery options for extensions, exclusions, and filters.
 * @returns The discovered files plus aggregated skipped extensions.
 */
export async function discoverFilesDetailed(
  rootDir: string = process.cwd(),
  options: FileDiscoveryOptions = {}
): Promise<DiscoverFilesDetailedResult> {
  const counts = new Map<string, number>();
  const onSkippedExtension = (ext: string) => {
    counts.set(ext, (counts.get(ext) ?? 0) + 1);
  };
  const files = await findFiles(rootDir, { ...options, onSkippedExtension });
  const skippedExtensions = [...counts.entries()]
    .map(([ext, count]) => ({ ext, count }))
    .sort((a, b) => b.count - a.count || a.ext.localeCompare(b.ext));
  return { files, skippedExtensions };
}