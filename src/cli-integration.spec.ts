/**
 * CLI integration tests — exercises the real CLI entry point via child_process.
 *
 * These tests exist because unit tests only hit the service layer.
 * The pattern across Spec 07-08 close-out showed that every gate that ran
 * against the real surface caught something: stubs, crashes, dead graphs —
 * all behind a green unit test suite.
 *
 * Key regressions caught:
 * - `index sync` was a TODO stub behind green tests (Spec 07)
 * - `initParsers()` was missing from the CLI handler since Spec 08 landed
 * - `code-audit changed` crashed on DB init since Spec 04 (the product bet)
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, writeFile, mkdir } from 'fs/promises';
import { rmSync, accessSync, existsSync, readFileSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execSync } from 'child_process';

const CLI_SCRIPT = join(__dirname, 'cli.ts');

/**
 * Build the right command for invoking the CLI.
 * Prefer `node dist/cli.js` (built); fall back to `npx tsx src/cli.ts` (dev).
 */
function cliCommand(args: string): string {
  const distCli = join(__dirname, '..', 'dist', 'cli.js');
  try {
    accessSync(distCli);
    return `node "${distCli}" ${args}`;
  } catch {
    return `npx tsx "${CLI_SCRIPT}" ${args}`;
  }
}

/** The `index sync --json` argument string for one path (a setup input, built in one place). */
function indexSyncArgs(path: string): string {
  return `index sync --path "${path}" --json`;
}

export function runCli(args: string, cwd: string): { stdout: string; stderr: string; exitCode: number } {
  const cmd = cliCommand(args);
  try {
    const stdout = execSync(cmd, {
      cwd,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 30_000,
      env: { ...process.env, CODE_AUDITOR_DATA_DIR: cwd },
    });
    return { stdout, stderr: '', exitCode: 0 };
  } catch (err: any) {
    return {
      stdout: err.stdout || '',
      stderr: err.stderr || '',
      exitCode: err.status || 1,
    };
  }
}

describe('CLI integration — index sync', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'ca-cli-sync-'));
  });

  afterEach(() => {
    try { rmSync(testDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  // ── P1: single-file sync — proves initParsers() is called and works ──────

  it('synchronizeFile exits 0 and indexes a single .ts file', async () => {
    await mkdir(join(testDir, 'src'), { recursive: true });
    const filePath = join(testDir, 'src', 'single.ts');
    await writeFile(filePath, [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      '',
      'export function multiply(a: number, b: number): number {',
      '  return a * b;',
      '}',
    ].join('\n'));

    const result = runCli(indexSyncArgs(filePath), testDir);

    expect(result.exitCode).toBe(0);
    // JSON output has pretty-print spacing
    const parsed = JSON.parse(result.stdout);
    expect(parsed.success).toBe(true);
    expect(parsed.mode).toBe('sync');
    // synchronizeFile returns added/updated/removed counts
    expect(parsed.added).toBe(2);
  });

  // ── P2: directory sync (cold DB — discovers files from filesystem) ──

  it('deepSync on a cold index discovers files from the filesystem', async () => {
    await mkdir(join(testDir, 'src'), { recursive: true });
    await writeFile(join(testDir, 'src', 'file.ts'), 'export const X = 1;');

    // deepSync discovers files from the filesystem when projectRoot is provided.
    // The file has no functions (only a const), so added=0 but syncedFiles=1.
    const result = runCli(indexSyncArgs(testDir), testDir);

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.success).toBe(true);
    expect(parsed.mode).toBe('sync');
    expect(parsed.syncedFiles).toBe(1);
    expect(parsed.addedFunctions).toBe(0);
  });

  // ── P3: does not crash with empty directory ────────────────────────────────

  it('exits 0 on an empty directory without crashing', async () => {
    const dataDir = join(testDir, 'data');
    await mkdir(dataDir, { recursive: true });
    await mkdir(join(testDir, 'emptydir'), { recursive: true });

    const result = runCli(indexSyncArgs(`${testDir}/emptydir`), testDir);

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.success).toBe(true);
  });

  // ── P4: file with parse errors — tree-sitter error tolerance ──────────────
  // tree-sitter produces error-recovery nodes (ERROR) rather than throwing.
  // The scanner finds zero scan-worthy functions in garbled input — added=0,
  // exit 0. "Doesn't crash" means it doesn't hang, segfault, or produce a
  // stack trace.

  it('exits 0 with added=0 on a file with parse errors — no crash or hang', async () => {
    await mkdir(join(testDir, 'broken'), { recursive: true });
    const badPath = join(testDir, 'broken', 'bad.ts');
    await writeFile(badPath, 'not valid typescript @@@@');

    const result = runCli(indexSyncArgs(badPath), testDir);

    // tree-sitter is error-tolerant — produces AST with ERROR nodes,
    // Scanner finds zero functions in garbled input. Clean termination.
    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.success).toBe(true);
    expect(parsed.added).toBe(0);
  });
});

// ── Gap 3 (hook fix): foreign CWD project root forwarding ─────────────────────
// The hook script passes -p "${CLAUDE_PROJECT_DIR}" to ensure the changed
// command resolves the project root correctly even when CWD differs from
// the project directory. These tests verify the -p flag is honored.

describe('CLI integration — foreign CWD with -p', () => {
  let projectDir: string;
  let foreignCwd: string;

  beforeEach(async () => {
    projectDir = await mkdtemp(join(tmpdir(), 'ca-foreign-project-'));
    foreignCwd = await mkdtemp(join(tmpdir(), 'ca-foreign-cwd-'));
    await mkdir(join(projectDir, 'src'), { recursive: true });
  });

  afterEach(() => {
    try { rmSync(projectDir, { recursive: true, force: true }); } catch { /* ignore */ }
    try { rmSync(foreignCwd, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('changed --stdin with -p works when run from a foreign CWD', async () => {
    // Write a source file in the project with an undocumented exported function
    const srcFile = join(projectDir, 'src', 'helper.ts');
    await writeFile(srcFile, [
      'export function doStuff(x: number): number {',
      '  const a = x + 1;',
      '  const b = a * 2;',
      '  const c = b - 3;',
      '  const d = c / 4;',
      '  return d;',
      '}',
    ].join('\n'));

    // The 'changed' command with a file list (not 'changed' scope) audits
    // the listed files directly. Pipe an absolute file path via stdin.
    // The undocumented `doStuff` is an high-severity finding, which Spec 45 R2
    // blocks (exit 2) — but the command must still resolve the project via -p
    // (not the foreign CWD) and emit parseable JSON on stdout.
    let stdout = '';
    let exitCode = 0;
    try {
      stdout = execSync(
        cliCommand(`changed --stdin --json -p "${projectDir}"`),
        {
          cwd: foreignCwd,
          encoding: 'utf-8',
          input: `${srcFile}\n`,
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 30_000,
          env: { ...process.env, CODE_AUDITOR_DATA_DIR: projectDir },
        }
      );
    } catch (err: any) {
      stdout = err.stdout || '';
      exitCode = err.status ?? 1;
    }

    // The finding path is project-relative, not resolved from the CWD — the audit
    // ran against the project -p named. §15 deleted GLOBAL_ONLY_ANALYZERS, so the
    // exported helper also produces a high `unreferenced-module` finding (no
    // in-scope importer) alongside the high `function-documentation` finding.
    // Both are anchored at `src/helper.ts`, so `violations[0].file` still proves
    // -p forwarding; assert the documentation finding is present rather than first.
    expect(exitCode).toBe(2);
    const parsed = JSON.parse(stdout.trim());
    expect(Array.isArray(parsed.violations)).toBe(true);
    expect(parsed.violations[0].file).toBe('src/helper.ts');
    expect(
      parsed.violations.some(
        (v: any) => v.rule === 'function-documentation' && v.severity === 'high',
      ),
    ).toBe(true);
    expect(parsed.violations.every((v: any) => v.file.startsWith('src/'))).toBe(true);
  });

  it('changed with -p from foreign CWD finds project-specific config', async () => {
    // Write a .codeauditor.json that ONLY enables the documentation analyzer
    const configFile = join(projectDir, '.codeauditor.json');
    await writeFile(configFile, JSON.stringify({
    }));

    // Source file that is fully documented (summary + @param + @returns), so the
    // documentation analyzer produces no findings and the command exits 0.
    const srcFile = join(projectDir, 'src', 'lib.ts');
    await writeFile(srcFile, [
      '/**',
      ' * A well-documented function.',
      ' * @param x The input value.',
      ' * @returns The computed result.',
      ' */',
      'export function documented(x: number): number {',
      '  const a = x + 1;',
      '  const b = a * 2;',
      '  const c = b - 3;',
      '  const d = c / 4;',
      '  return d;',
      '}',
    ].join('\n'));

    // Run from foreign CWD with -p. §15 deleted analyzer selection, so the empty
    // `.codeauditor.json` no longer gates analyzers — but the command must still
    // resolve the project via -p and emit parseable JSON on stdout. The function
    // is fully documented (no documentation finding). The exported module has no
    // in-scope importer, but a changed-scope graph is partial, so
    // `unreferenced-module` withholds its finding and reports a
    // `partial-import-graph` coverage diagnostic instead — the command exits 0.
    let stdout = '';
    let exitCode = 0;
    try {
      stdout = execSync(
        cliCommand(`changed --stdin --json -p "${projectDir}"`),
        {
          cwd: foreignCwd,
          encoding: 'utf-8',
          input: `${srcFile}\n`,
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 30_000,
          env: { ...process.env, CODE_AUDITOR_DATA_DIR: projectDir },
        }
      );
    } catch (err: any) {
      stdout = err.stdout || '';
      exitCode = err.status ?? 1;
    }

    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.trim());
    expect(Array.isArray(parsed.violations)).toBe(true);
    expect(Array.isArray(parsed.diagnostics)).toBe(true);
    expect(parsed.violations.some((v: any) => v.rule === 'unreferenced-module')).toBe(false);
    // -p forwarded the project root: the project's file was analyzed and its
    // partial-graph disposition reported.
    expect(
      parsed.diagnostics.some(
        (d: any) => d.kind === 'partial-import-graph' && (d.file === srcFile || d.file === 'src/lib.ts'),
      ),
    ).toBe(true);
  });
});

// ── search reads the index audit wrote, under CODE_AUDITOR_DATA_DIR ──────────
// Regression: with CODE_AUDITOR_DATA_DIR set, `audit --path .` wrote
// `<dir>/projects/<hash>/index.db` but `search` (no projectRoot) opened the flat
// `<dir>/index.db` and returned `{"totalCount":0}`. `search` also had no -p.

describe('CLI integration — search reads the index audit wrote (CODE_AUDITOR_DATA_DIR)', () => {
  let projectDir: string;
  let foreignCwd: string;
  let dataDir: string;

  /** Run the CLI with the data dir set; never throws (returns stdout + exit code). */
  function runWithDataDir(args: string, cwd: string): { stdout: string; exitCode: number } {
    try {
      const stdout = execSync(cliCommand(args), {
        cwd,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 60_000,
        env: { ...process.env, CODE_AUDITOR_DATA_DIR: dataDir },
      });
      return { stdout, exitCode: 0 };
    } catch (err: any) {
      return { stdout: err.stdout || '', exitCode: err.status ?? 1 };
    }
  }

  beforeEach(async () => {
    projectDir = await mkdtemp(join(tmpdir(), 'ca-search-project-'));
    foreignCwd = await mkdtemp(join(tmpdir(), 'ca-search-cwd-'));
    dataDir = await mkdtemp(join(tmpdir(), 'ca-search-data-'));
    await writeFile(join(projectDir, 'package.json'), '{"name":"search-repro"}');
    await mkdir(join(projectDir, 'src'), { recursive: true });
    await writeFile(join(projectDir, 'src', 'greet.ts'), [
      '/** Greet someone. @param name Who. @returns The greeting. */',
      'export function greetSomeone(name: string): string {',
      '  return `hi ${name}`;',
      '}',
    ].join('\n'));
    // The audit indexes the project into the data dir (exit code is the gate's
    // business, not this test's — only the index it leaves behind matters).
    runWithDataDir('audit --path . --format json', projectDir);
  });

  afterEach(() => {
    for (const d of [projectDir, foreignCwd, dataDir]) {
      try { rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('search from the project directory returns the functions the audit indexed', () => {
    const { stdout, exitCode } = runWithDataDir('search "lang:typescript" --json', projectDir);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.totalCount).toBeGreaterThan(0);
    expect(parsed.functions.map((f: any) => f.name)).toContain('greetSomeone');
    // No flat, project-less index was created beside the per-project one.
    expect(existsSync(join(dataDir, 'index.db'))).toBe(false);
  });

  it('search -p <project> from another directory returns that project\'s functions', () => {
    const { stdout, exitCode } = runWithDataDir(`search "lang:typescript" --json -p "${projectDir}"`, foreignCwd);
    expect(exitCode).toBe(0);
    const parsed = JSON.parse(stdout.trim());
    expect(parsed.functions.map((f: any) => f.name)).toContain('greetSomeone');
  });

  it('search from another directory without -p does not read the project\'s index', () => {
    const { stdout, exitCode } = runWithDataDir('search "lang:typescript" --json', foreignCwd);
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.trim()).totalCount).toBe(0);
  });
});

// ── Gap 4 (CSS discovery): Defect #1 regression guard ──────────────────────────
// The style analyzer's bench suite seeds tables directly in-memory, bypassing
// production file-discovery wiring. All 13 bench analyzers passed green while
// the production index never saw a single CSS file — ALL_EXTENSIONS was missing
// CSS_EXTENSIONS. Bench-can't-see-production-wiring is a systemic gap: every
// module wired through discoverFiles() at sync time is vulnerable.
//
// This test exercises the real CLI surface. If ALL_EXTENSIONS excludes .css,
// syncedFiles = 0 in a directory containing only a CSS file — the same
// regression Defect #1 exposed.

describe('CSS discovery at installed surface (Gap 4)', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'ca-css-discovery-'));
  });

  afterEach(() => {
    try { rmSync(testDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('discovers .css files via index sync (regression guard for ALL_EXTENSIONS)', async () => {
    await mkdir(join(testDir, 'styles'), { recursive: true });
    await writeFile(join(testDir, 'styles', 'theme.css'), [
      ':root {',
      '  --color-primary: #3b82f6;',
      '  --spacing-md: 16px;',
      '}',
      '',
      '.button {',
      '  background-color: var(--color-primary);',
      '  padding: var(--spacing-md);',
      '}',
    ].join('\n'));

    const result = runCli(indexSyncArgs(testDir), testDir);

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.success).toBe(true);
    // The CSS file must be counted in syncedFiles — if ALL_EXTENSIONS
    // excludes .css, discoverFiles() never sees it and syncedFiles = 0.
    expect(parsed.syncedFiles).toBeGreaterThanOrEqual(1);
  });

  it('discovers .scss files via index sync', async () => {
    await mkdir(join(testDir, 'scss'), { recursive: true });
    await writeFile(join(testDir, 'scss', 'vars.scss'), [
      '$primary: #3b82f6;',
      '$spacing: 16px;',
      '',
      '.card {',
      '  color: $primary;',
      '  margin: $spacing;',
      '}',
    ].join('\n'));

    const result = runCli(indexSyncArgs(testDir), testDir);

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.success).toBe(true);
    expect(parsed.syncedFiles).toBeGreaterThanOrEqual(1);
  });

  it('returns syncedFiles=0 for empty directory (sanity — no false discovery)', async () => {
    await mkdir(join(testDir, 'empty'), { recursive: true });

    const result = runCli(indexSyncArgs(`${testDir}/empty`), testDir);

    expect(result.exitCode).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.success).toBe(true);
    // No files in the directory → nothing to discover
    expect(parsed.syncedFiles).toBe(0);
  });
});

/**
 * A2 gate — SKILL.md doc-CLI parity (Spec 11 R6 + task #226 expansion).
 *
 * Verifies that every code-audit flag and subcommand referenced in the
 * canonical SKILL.md bash code blocks exists in the actual CLI's --help
 * output. This gate expansion was motivated by Defect #3 (v3.4.1 release
 * validation): the SKILL.md shipped with `--tool claude` as a generate-config
 * flag, but the CLI never supported it. The A2 gate ran only against the
 * style layer (frontmatter, keyword presence) — it never checked whether
 * the flags taught to agents actually exist.
 *
 * Two checks:
 *   1. Flag parity — every --flag / -f in a code block appears in the
 *      corresponding subcommand's --help output.
 *   2. Subcommand parity — every non-flag token (e.g. `rules-list`,
 *      `from-audit`, `sync`) appears as a recognized subcommand in the
 *      base command's --help, or as a nested subcommand.
 *
 * Non-breaking: if the CLI binary is unavailable, tests skip cleanly.
 */
describe('A2 gate — SKILL.md doc-CLI parity', () => {
  const { readFileSync, existsSync } = require('fs');
  const { resolve, dirname } = require('path');
  const { fileURLToPath } = require('url');
  const { execSync } = require('child_process');

  const __dirname2 = dirname(fileURLToPath(import.meta.url));
  const SKILL_PATH = resolve(__dirname2, '..', 'plugin', 'skills', 'code-auditor', 'SKILL.md');

  // ── helpers ──────────────────────────────────────────────────────────

  /** Token that names a CLI subcommand (not a flag, value, or placeholder). */
  const KNOWN_SUBCOMMANDS = new Set([
    // Top-level commands
    'search', 'audit', 'changed', 'index', 'config', 'map',
    'codemap', 'tasks', 'hotspots', 'risk', 'ledger', 'conventions',
    'generate-config', 'gen', 'baseline', 'install', 'coverage',
    'next-file', 'dismiss',
    // config subcommands
    'rules-list', 'rules-check', 'profiles', 'detection',
    // tasks subcommands
    'list', 'create', 'get', 'update', 'complete', 'delete', 'from-audit',
    // index subcommands
    'sync', 'cleanup', 'reset', 'status',
    // conventions subcommands
    'propose',
    // ledger subcommands
    'trends',
    // Spec 41 detached-run read commands (top-level)
    'result', 'jobs',
  ]);

  function looksLikeSubcommand(token: string): boolean {
    if (token.startsWith('-')) return false;              // flag
    if (token.startsWith('<') && token.endsWith('>')) return false; // placeholder
    if (token.startsWith('"') || token.startsWith("'")) return false; // quoted value
    if (token === 'code-audit' || token === 'code-auditor-mcp') return false;
    // Only match known subcommands — avoids treating flag values (e.g. --language go,
    // --agent cursor) as subcommands.
    return KNOWN_SUBCOMMANDS.has(token);
  }

  /**
   * Parse a code-audit command line into { subcommandPath, flags }.
   *   "code-audit tasks create --title 'Fix' --priority high"
   *   → subcommandPath: ["tasks", "create"], flags: ["--title", "--priority"]
   */
  function parseSkillCommand(line: string): { subcommandPath: string[]; flags: string[] } | null {
    // Strip inline comments
    const commentIdx = line.indexOf('#');
    const cmdLine = (commentIdx >= 0 ? line.slice(0, commentIdx) : line).trim();
    if (!cmdLine.startsWith('code-audit') && !cmdLine.startsWith('code-auditor-mcp')) return null;

    const tokens = cmdLine.split(/\s+/).filter(Boolean);
    const subcommandPath: string[] = [];
    const flags: string[] = [];

    let i = 1; // skip 'code-audit' / 'code-auditor-mcp'
    for (; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.startsWith('-')) {
        flags.push(token);
        // Skip the value argument if next token doesn't look like a flag/subcommand
        if (i + 1 < tokens.length) {
          const next = tokens[i + 1];
          if (!next.startsWith('-') && !looksLikeSubcommand(next)) {
            i++; // consume the value
          }
        }
      } else if (looksLikeSubcommand(token)) {
        subcommandPath.push(token);
      }
      // else: skip values/placeholders
    }

    return { subcommandPath, flags };
  }

  /**
   * For a parsed command, determine which CLI help to query.
   *   ["tasks", "create"] → "tasks create --help"
   *   ["config"]         → "config --help"
   *   []                 → "--help"
   */
  function helpForPath(subcommandPath: string[]): string {
    if (subcommandPath.length === 0) return '--help';
    return `${subcommandPath.join(' ')} --help`;
  }

  /** Cached help outputs — spawn the CLI once per target. */
  const helpCache = new Map<string, string>();

  function getHelpOutput(helpCmd: string): string {
    if (helpCache.has(helpCmd)) return helpCache.get(helpCmd)!;
    const cmd = cliCommand(helpCmd);
    try {
      const out = execSync(cmd, {
        encoding: 'utf-8',
        stdio: 'pipe',
        timeout: 15_000,
      });
      helpCache.set(helpCmd, out);
      return out;
    } catch (err: any) {
      const fallback = (err.stdout || '') + (err.stderr || '');
      helpCache.set(helpCmd, fallback);
      return fallback;
    }
  }

  // ── parse SKILL.md ───────────────────────────────────────────────────

  const skillContent = readFileSync(SKILL_PATH, 'utf-8');

  // Extract all bash code blocks and inline backtick commands
  const codeBlockRegex = /```bash\n([\s\S]*?)```/g;
  const parsedCommands: Array<{ subcommandPath: string[]; flags: string[]; raw: string }> = [];

  let blockMatch;
  while ((blockMatch = codeBlockRegex.exec(skillContent)) !== null) {
    const lines = blockMatch[1].split('\n');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const parsed = parseSkillCommand(trimmed);
      if (parsed) {
        parsedCommands.push({ ...parsed, raw: trimmed });
      }
    }
  }

  // Inline backticks: `code-audit search "calls:<fn>"`
  const inlineCmdRegex = /`(code-audit(?:or-mcp)?\s+[^`]+)`/g;
  while ((blockMatch = inlineCmdRegex.exec(skillContent)) !== null) {
    const trimmed = blockMatch[1].trim();
    const parsed = parseSkillCommand(trimmed);
    if (parsed) {
      // Skip duplicates — same command line already captured from code blocks
      const dup = parsedCommands.some(
        c => c.subcommandPath.join(' ') === parsed.subcommandPath.join(' ') &&
             c.flags.join(',') === parsed.flags.join(',')
      );
      if (!dup) parsedCommands.push({ ...parsed, raw: trimmed });
    }
  }

  // Group by help target so we only run --help once per unique subcommand path.
  //   target: { flags, subcmds, samples }
  const byTarget = new Map<string, { flags: Set<string>; subcmds: Set<string>; samples: string[] }>();

  for (const cmd of parsedCommands) {
    const target = helpForPath(cmd.subcommandPath);
    if (!byTarget.has(target)) {
      byTarget.set(target, { flags: new Set(), subcmds: new Set(), samples: [] });
    }
    const entry = byTarget.get(target)!;
    for (const f of cmd.flags) entry.flags.add(f);
    entry.samples.push(cmd.raw);

    // When a command has nested subcommands (e.g. "config profiles --file"),
    // also verify that the parent lists the subcommand.
    if (cmd.subcommandPath.length > 1) {
      const parentTarget = helpForPath(cmd.subcommandPath.slice(0, -1));
      if (!byTarget.has(parentTarget)) {
        byTarget.set(parentTarget, { flags: new Set(), subcmds: new Set(), samples: [] });
      }
      const parentEntry = byTarget.get(parentTarget)!;
      parentEntry.subcmds.add(cmd.subcommandPath[cmd.subcommandPath.length - 1]);
      parentEntry.samples.push(cmd.raw);
    }
  }

  // ── tests ────────────────────────────────────────────────────────────

  // Guard: CLI must be available (either built dist/ or npx tsx fallback).
  const cliAvailable = (() => {
    try {
      getHelpOutput('--help');
      return true;
    } catch {
      return false;
    }
  })();

  const itIfCli = cliAvailable ? it : it.skip;

  // Check each help target
  for (const [target, entry] of byTarget) {
    const { flags, subcmds } = entry;

    if (flags.size === 0 && subcmds.size === 0) continue;

    describe(`"code-audit ${target}"`, () => {
      let helpText: string;
      beforeAll(() => {
        helpText = getHelpOutput(target);
      });

      if (flags.size > 0) {
        itIfCli(`flag(s) in SKILL.md exist in CLI --help`, () => {
          const missing = [...flags].filter(f => !helpText.includes(f));
          expect(missing).toEqual([]);
        });
      }

      if (subcmds.size > 0) {
        itIfCli(`nested subcommand(s) in SKILL.md exist in parent --help`, () => {
          const missing = [...subcmds].filter(s => !helpText.includes(s));
          expect(missing).toEqual([]);
        });
      }
    });
  }

  // Sanity: there should be command references to verify
  itIfCli('has command references to verify', () => {
    expect(parsedCommands.length).toBeGreaterThan(0);
  });
});

// ── INSERT/DELETE table patterns + dbWrapperNames provenance fixture ──────────
// Proves two fixes that were previously invisible without a regression guard:
//   1. INSERT INTO / DELETE FROM regex patterns in extractTables() surfacing
//      tables that are never SELECTed/JOINed/UPDATEd.
//   2. Locally-defined DB wrapper functions (d1Exec) recognized by
//      addNameListFallbacks() when dbWrapperNames is passed to
//      buildProvenanceContext().
//
// The fixture has:
//   - audit_log: only INSERTed into (invisible without INSERT INTO pattern)
//   - expired_sessions: only DELETEd from (invisible without DELETE FROM pattern)
//   - migration_log: INSERTed/DELETEd via locally-defined d1Exec() wrapper
//                     (invisible without dbWrapperNames provenance fix)
//
// The tables are declared org-scoped via analyzerConfigs["data-access"]
// .orgFilterTables so the extracted tables surface through `missing-org-filter`
// — the semantically correct consumer of "this write touches a tenant-scoped
// table". Before the unfiltered-query adjudication (which removed pure writes
// from that rule), these INSERT/DELETE-only tables were instead surfaced by
// `unfiltered-query` labeling a pure write as an "unfiltered read" — a false
// positive this fixture no longer depends on.

describe('INSERT/DELETE table patterns + provenance fixture', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'ca-insert-delete-'));
    // Copy fixture tree into temp dir
    const fixtureDir = join(__dirname, '..', 'tests', 'fixtures', 'insert-delete-tables');
    execSync(`cp -r "${fixtureDir}/." "${testDir}/"`, { encoding: 'utf-8' });
  });

  afterEach(() => {
    try { rmSync(testDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('surfaces INSERT-only and DELETE-only tables in data-access violations', () => {
    // Run full audit against the fixture project
    const runResult = runCli(
      `audit --path "${testDir}" -f json -o "${testDir}"`,
      testDir
    );

    expect(runResult.exitCode).toBe(0);

    // Read the JSON report
    const reportPath = join(testDir, 'audit-report.json');
    const reportRaw = execSync(`cat "${reportPath}"`, { encoding: 'utf-8' });
    const report = JSON.parse(reportRaw);

    // Collect all violation messages from the data-access analyzer family.
    // Spec 62 Amendment B — missing-org-filter findings (which carry the table
    // names this test asserts on) now emit from the Stage-4 `data-access-org-filter`
    // reducer, so merge the sibling bucket into the Stage-2 data-access bucket.
    const messages: string[] = [
      ...(report.analyzerResults?.['data-access']?.violations ?? []),
      ...(report.analyzerResults?.['data-access-org-filter']?.violations ?? []),
    ].map((v: any) => v.message);
    const allText = messages.join('\n');

    // audit_log — INSERT-only table (proves INSERT INTO pattern fix)
    expect(allText).toContain('audit_log');

    // expired_sessions — DELETE-only table (proves DELETE FROM pattern fix)
    expect(allText).toContain('expired_sessions');

    // migration_log — accessed via locally-defined d1Exec() wrapper
    // (proves dbWrapperNames provenance fix — without it, d1Exec is invisible)
    expect(allText).toContain('migration_log');
  });

  it('sanity: d1Exec provenance fix — locally-defined wrapper appears in violation symbol', () => {
    const runResult = runCli(
      `audit --path "${testDir}" -f json -o "${testDir}"`,
      testDir
    );

    expect(runResult.exitCode).toBe(0);

    const reportPath = join(testDir, 'audit-report.json');
    const reportRaw = execSync(`cat "${reportPath}"`, { encoding: 'utf-8' });
    const report = JSON.parse(reportRaw);

    const violations: any[] = [
      ...(report.analyzerResults?.['data-access']?.violations ?? []),
      ...(report.analyzerResults?.['data-access-org-filter']?.violations ?? []),
    ];

    // d1Exec is a locally-defined DB wrapper function in the fixture.
    // Without the dbWrapperNames provenance fix in pipelineAdapters.ts,
    // addNameListFallbacks would never find d1Exec in the source and the
    // call sites at lines 45-46 would not be attributed as DB operations.
    // The presence of violations with symbol containing d1Exec proves
    // the provenance fix works end-to-end.
    const d1ExecViolations = violations.filter((v: any) =>
      v.symbol?.includes('d1Exec')
    );
    expect(d1ExecViolations.length).toBeGreaterThanOrEqual(2);

    // Both violations should originate from runMigration (the caller)
    for (const v of d1ExecViolations) {
      expect(v.symbol).toContain('runMigration');
    }
  });
});

// ── Report-write safety — no file into the audited tree without consent ─────
// A bare `audit --format json` used to write `audit-report.json` into the
// audited project's root (`options.output || process.cwd()`), silently
// overwriting any existing file. The report writer now (a) defaults to stdout
// when no `--output` is given and (b) refuses to clobber an existing report file
// unless `--overwrite` is passed.
describe('report-write safety', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'ca-report-write-'));
    // Minimal valid project so the audit reaches the report-writing step.
    await mkdir(join(testDir, 'src'), { recursive: true });
    await writeFile(join(testDir, 'src', 'widget.tsx'), 'export const Widget = () => <div className="card">hi</div>;\n', 'utf-8');
  });

  afterEach(() => {
    try { rmSync(testDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('--format json without --output writes nothing to disk and emits the report on stdout', () => {
    const { stdout } = runCli(`audit --path "${testDir}" -f json`, testDir);

    expect(existsSync(join(testDir, 'audit-report.json'))).toBe(false);
    expect(stdout).toContain('analyzerResults');
  });

  it('--format json --output onto an existing report fails rather than clobbering it', () => {
    const outDir = join(testDir, 'reports');
    mkdirSync(outDir, { recursive: true });
    const reportPath = join(outDir, 'audit-report.json');
    writeFileSync(reportPath, '{"sentinel": true}\n', 'utf-8');

    const { exitCode, stderr } = runCli(`audit --path "${testDir}" -f json -o "${outDir}"`, testDir);

    expect(exitCode).toBe(1);
    expect(readFileSync(reportPath, 'utf-8')).toBe('{"sentinel": true}\n');
    expect(stderr).toContain('Refusing to overwrite');
  });

  it('--format json --output --overwrite replaces an existing report', () => {
    const outDir = join(testDir, 'reports');
    mkdirSync(outDir, { recursive: true });
    const reportPath = join(outDir, 'audit-report.json');
    writeFileSync(reportPath, '{"sentinel": true}\n', 'utf-8');

    runCli(`audit --path "${testDir}" -f json -o "${outDir}" --overwrite`, testDir);

    const after = readFileSync(reportPath, 'utf-8');
    expect(after).not.toBe('{"sentinel": true}\n');
    expect(after).toContain('analyzerResults');
  });
});

// `map -o <file>` used to `fs.writeFile(options.output, ...)` with no existence
// check — the same silent-clobber defect as the report writer. It now refuses to
// overwrite an existing file unless `--overwrite` is passed.
describe('map output safety', () => {
  let testDir: string;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'ca-map-write-'));
  });

  afterEach(() => {
    try { rmSync(testDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('map -o onto an existing file fails rather than clobbering it', () => {
    const outPath = join(testDir, 'map.txt');
    writeFileSync(outPath, 'sentinel\n', 'utf-8');

    const { exitCode, stderr } = runCli(`map -p "${testDir}" -o "${outPath}"`, testDir);

    expect(exitCode).toBe(1);
    expect(readFileSync(outPath, 'utf-8')).toBe('sentinel\n');
    expect(stderr).toContain('Refusing to overwrite');
  });

  it('map -o --overwrite replaces an existing file', () => {
    const outPath = join(testDir, 'map.txt');
    writeFileSync(outPath, 'sentinel\n', 'utf-8');

    const { exitCode } = runCli(`map -p "${testDir}" -o "${outPath}" --overwrite`, testDir);

    expect(exitCode).toBe(0);
    expect(readFileSync(outPath, 'utf-8')).not.toBe('sentinel\n');
  });
});

// ── Spec 41 — detached runs & queryable findings (CLI surface) ──────────────
// Exercises the four Spec 41 commands end-to-end against a real detached run:
//   audit --detach → status → result → jobs.
//
// The detached child is a separate OS process (spawned with `detached: true` +
// `unref()`), so the test must poll `status` until the run reaches a terminal
// state before asserting — and before `afterEach` tears the temp dir down from
// under a still-running child.

describe('CLI integration — Spec 41 detached runs', () => {
  let testDir: string;
  let fixtureDir: string;

  beforeEach(async () => {
    testDir = await mkdtemp(join(tmpdir(), 'ca-spec41-'));
    fixtureDir = join(testDir, 'project');
    await mkdir(join(fixtureDir, 'src'), { recursive: true });
    await writeFile(join(fixtureDir, 'src', 'index.ts'), [
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
    ].join('\n'));
  });

  afterEach(() => {
    try { rmSync(testDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  function pollStatus(jobId: string, timeoutMs = 45_000): any {
    const deadline = Date.now() + timeoutMs;
    let last: any = null;
    while (Date.now() < deadline) {
      const res = runCli(`status "${jobId}" -p "${fixtureDir}" --json`, testDir);
      expect(res.exitCode).toBe(0);
      last = JSON.parse(res.stdout);
      if (last.status === 'completed' || last.status === 'failed') return last;
      execSync(`sleep 0.5`);
    }
    return last;
  }

  it('audit --detach → status → result → jobs round-trips a completed run', async () => {
    const detach = runCli(`audit --detach -p "${fixtureDir}"`, testDir);
    expect(detach.exitCode).toBe(0);

    const jobId = detach.stdout.match(/job ([0-9a-f-]{36})/)?.[1];
    expect(jobId).toBeTruthy();
    expect(detach.stdout).toContain('Audit detached');

    // status reaches a terminal state (completed, not failed)
    const final = pollStatus(jobId!);
    expect(final.status).toBe('completed');
    expect(final.projectRoot).toBe(fixtureDir);
    expect(final.staleness).toBeTruthy();
    expect(final.staleness.stale).toBe(false);

    // jobs lists the run (newest first) with a staleness badge
    const jobs = runCli(`jobs -p "${fixtureDir}" --json`, testDir);
    expect(jobs.exitCode).toBe(0);
    const jobsArr = JSON.parse(jobs.stdout);
    expect(Array.isArray(jobsArr)).toBe(true);
    expect(jobsArr.map((j: any) => j.runId)).toContain(jobId);

    // result --count returns grouped findings keyed by run id
    const counts = runCli(`result "${jobId}" -p "${fixtureDir}" --count --json`, testDir);
    expect(counts.exitCode).toBe(0);
    const countJson = JSON.parse(counts.stdout);
    expect(countJson.runId).toBe(jobId);
    expect(Array.isArray(countJson.groups)).toBe(true);

    // result --state returns coverage rows keyed by run id
    const coverage = runCli(`result "${jobId}" -p "${fixtureDir}" --state --json`, testDir);
    expect(coverage.exitCode).toBe(0);
    const covJson = JSON.parse(coverage.stdout);
    expect(covJson.runId).toBe(jobId);
    expect(Array.isArray(covJson.coverage)).toBe(true);
    expect(covJson.coverage.length).toBeGreaterThan(0);
  }, 90_000);

  it('status exits non-zero for an unknown job id', () => {
    const res = runCli(`status "00000000-0000-0000-0000-000000000000" -p "${fixtureDir}" --json`, testDir);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain('Job not found');
  });
});
