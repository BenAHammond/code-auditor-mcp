/**
 * Plugin manifest validation tests — Spec 07 R1.2
 *
 * Validates that plugin.json, marketplace.json, hooks.json, and skill files
 * conform to the schemas documented at code.claude.com/docs (verified 2026-07-16).
 *
 * Note: .mcp.json was deliberately removed in A2 remediation (skill + CLI path
 * is cheaper — no standing tool-schema token cost).
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, existsSync, accessSync, constants as fsConstants } from 'fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve, dirname, join, relative } from 'path';
import { fileURLToPath } from 'url';
import { initializeLanguages } from './languages/index.js';
import { getSourceExtensions } from './utils/fileDiscovery.js';
import { isEnvFileName } from './utils/globLists.js';
import { HOOK_LOG_DIR_TAIL, HOOK_LOG_FILE } from './hookLogPath.generated.js';
import { createHook, semverOf, SOURCE_EXTENSIONS, PLUGIN_SENTINEL, isAuditedSourceFile } from '../plugin/scripts/hook.mjs';
import { fakeHookDeps, exits, reportsVersion, type FakeProgram } from '../test/hermetic/hook.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = resolve(__dirname, '..', 'plugin');
const MARKETPLACE_DIR = resolve(__dirname, '..', '.claude-plugin');

function loadJson(path: string): any {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

describe('Plugin manifest (plugin.json)', () => {
  const manifest = loadJson(resolve(PLUGIN_DIR, '.claude-plugin', 'plugin.json'));

  it('has required fields', () => {
    expect(manifest).toHaveProperty('name');
    expect(manifest).toHaveProperty('description');
    expect(manifest).toHaveProperty('version');
  });

  it('name is kebab-case', () => {
    expect(manifest.name).toMatch(/^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/);
  });

  it('version is semver', () => {
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('version matches package.json', () => {
    const pkg = loadJson(resolve(__dirname, '..', 'package.json'));
    expect(manifest.version).toBe(pkg.version);
  });

  it('name is code-auditor', () => {
    expect(manifest.name).toBe('code-auditor');
  });

  it('has optional metadata fields', () => {
    expect(manifest.author).toHaveProperty('name');
    expect(manifest).toHaveProperty('homepage');
    expect(manifest).toHaveProperty('license');
  });

  it('does not have unexpected top-level fields', () => {
    const allowed = new Set([
      'name', 'description', 'version', 'author', 'displayName',
      'homepage', 'repository', 'license', 'keywords',
      'skills', 'commands', 'agents', 'hooks', 'mcpServers', 'lspServers',
      'category', 'tags', 'strict', 'defaultEnabled',
    ]);
    for (const key of Object.keys(manifest)) {
      expect(allowed.has(key), `unexpected field "${key}"`).toBe(true);
    }
  });
});

describe('Marketplace manifest (marketplace.json)', () => {
  const manifest = loadJson(resolve(MARKETPLACE_DIR, 'marketplace.json'));

  it('has required fields', () => {
    expect(manifest).toHaveProperty('name');
    expect(manifest).toHaveProperty('owner');
    expect(manifest).toHaveProperty('plugins');
  });

  it('owner has name', () => {
    expect(manifest.owner).toHaveProperty('name');
  });

  it('plugins is a non-empty array', () => {
    expect(Array.isArray(manifest.plugins)).toBe(true);
    expect(manifest.plugins.length).toBeGreaterThan(0);
  });

  it('each plugin entry has name and source', () => {
    for (const plugin of manifest.plugins) {
      expect(plugin).toHaveProperty('name');
      expect(plugin).toHaveProperty('source');
    }
  });

  it('plugin source points to ./plugin', () => {
    const codeAuditor = manifest.plugins.find(
      (p: any) => p.name === 'code-auditor',
    );
    expect(codeAuditor).toBeDefined();
    expect(codeAuditor.source).toBe('./plugin');
  });

  it('marketplace name is kebab-case', () => {
    expect(manifest.name).toMatch(/^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/);
  });

  it('version in plugin entry matches plugin.json', () => {
    const pluginManifest = loadJson(
      resolve(PLUGIN_DIR, '.claude-plugin', 'plugin.json'),
    );
    const codeAuditor = manifest.plugins.find(
      (p: any) => p.name === 'code-auditor',
    );
    expect(codeAuditor.version).toBe(pluginManifest.version);
  });
});

describe('Hooks manifest (hooks.json)', () => {
  const hooks = loadJson(resolve(PLUGIN_DIR, 'hooks', 'hooks.json'));

  it('has hooks key', () => {
    expect(hooks).toHaveProperty('hooks');
  });

  it('has PostToolUse hook', () => {
    expect(hooks.hooks).toHaveProperty('PostToolUse');
    expect(Array.isArray(hooks.hooks.PostToolUse)).toBe(true);
  });

  it('PostToolUse matcher targets Write|Edit', () => {
    const entry = hooks.hooks.PostToolUse[0];
    expect(entry).toHaveProperty('matcher');
    expect(entry.matcher).toBe('Write|Edit');
  });

  it('PostToolUse hook array contains a command hook', () => {
    const entry = hooks.hooks.PostToolUse[0];
    expect(entry).toHaveProperty('hooks');
    expect(Array.isArray(entry.hooks)).toBe(true);
    expect(entry.hooks.length).toBeGreaterThan(0);
  });

  it('inner hook is type command', () => {
    const inner = hooks.hooks.PostToolUse[0].hooks[0];
    expect(inner.type).toBe('command');
    expect(inner).toHaveProperty('command');
  });

  it('command references the hook-audit.sh script', () => {
    const inner = hooks.hooks.PostToolUse[0].hooks[0];
    expect(inner.command).toContain('hook-audit.sh');
  });

  it('command uses CLAUDE_PLUGIN_ROOT variable', () => {
    const inner = hooks.hooks.PostToolUse[0].hooks[0];
    expect(inner.command).toContain('${CLAUDE_PLUGIN_ROOT}');
  });

  it('guards an unset CLAUDE_PLUGIN_ROOT by failing loudly (stderr + non-zero)', () => {
    // When the host leaves CLAUDE_PLUGIN_ROOT unset the guard must not degrade
    // to a quiet success: it records the condition in the hook log (the file
    // hook-common.sh writes — src/hookLog.ts surfaces it on the next explicit
    // audit) AND writes the reason to stderr and exits non-zero so the failure
    // is visible to the agent immediately, not silently suppressed.
    const inner = hooks.hooks.PostToolUse[0].hooks[0];
    expect(inner.command).toContain('[ -z "${CLAUDE_PLUGIN_ROOT}" ]');
    expect(inner.command).toContain('exit 1');
    expect(inner.command).toContain('>&2');
    expect(inner.command).toContain('hook.log');
    expect(inner.command).toContain('HOOK NOT RUNNING');
    expect(inner.command).toContain('"${CLAUDE_PLUGIN_ROOT}"/scripts/hook-audit.sh');
  });

  it('guards an unset CLAUDE_PLUGIN_ROOT for the self-audit hook by failing loudly', () => {
    // The fourth guard (Directive J fold-in): the self-audit PostToolUse hook
    // (`PostToolUse[0].hooks[1]`, running hook-self-audit.sh) carries the same
    // fail-loud guard as its three siblings. The other three were already pinned;
    // this one was the gap. Same six assertions, same rationale — a recovered
    // hook must clear the condition via the positive HOOK RAN record, and the
    // unset-variable failure must never degrade to a quiet success.
    const inner = hooks.hooks.PostToolUse[0].hooks[1];
    expect(inner.command).toContain('[ -z "${CLAUDE_PLUGIN_ROOT}" ]');
    expect(inner.command).toContain('exit 1');
    expect(inner.command).toContain('>&2');
    expect(inner.command).toContain('hook.log');
    expect(inner.command).toContain('HOOK NOT RUNNING');
    expect(inner.command).toContain('"${CLAUDE_PLUGIN_ROOT}"/scripts/hook-self-audit.sh');
  });
});

describe('SessionStart warm hook (hook.mjs warm)', () => {
  const hooks = loadJson(resolve(PLUGIN_DIR, 'hooks', 'hooks.json'));

  it('registers a SessionStart command hook that warms on startup and resume', () => {
    expect(hooks.hooks).toHaveProperty('SessionStart');
    expect(Array.isArray(hooks.hooks.SessionStart)).toBe(true);
    const entry = hooks.hooks.SessionStart[0];
    expect(entry.matcher).toBe('startup|resume');
    expect(entry.hooks[0].type).toBe('command');
    expect(entry.hooks[0].command).toContain('hook-warm.sh');
  });

  it('guards an unset CLAUDE_PLUGIN_ROOT by failing loudly (stderr + non-zero)', () => {
    const command = hooks.hooks.SessionStart[0].hooks[0].command;
    expect(command).toContain('[ -z "${CLAUDE_PLUGIN_ROOT}" ]');
    expect(command).toContain('exit 1');
    expect(command).toContain('>&2');
    expect(command).toContain('hook.log');
    expect(command).toContain('HOOK NOT RUNNING');
    expect(command).toContain('"${CLAUDE_PLUGIN_ROOT}"/scripts/hook-warm.sh');
  });

  it('backgrounds the pinned install so it never blocks session start', () => {
    // A detached install, and the hook returns 0 immediately; a warm that blocked
    // session start would be worse than the cold fetch it avoids.
    const sp = scratchPlugin();
    const { hook, fake } = scratchHook(sp);
    expect(hook.warm()).toBe(0);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].cmd).toBe('npm');
    expect(fake.calls[0].detached).toBe(true);
    expect(fake.calls[0].args.slice(0, 2)).toEqual(['install', '--prefer-offline']);
  });

  it('installs to the same deterministic dir resolveCodeAudit uses (pinDir)', () => {
    // The warm must target the exact dir resolvePinnedBin installs into, so the
    // first edit's resolver finds the CLI already there — no PATH resolution that
    // a same-named global could shadow.
    const sp = scratchPlugin();
    const { hook, fake } = scratchHook(sp);
    hook.warm();
    const prefix = fake.calls[0].args[fake.calls[0].args.indexOf('--prefix') + 1];
    expect(prefix).toBe(hook.pinDir());
    expect(join(prefix, 'node_modules', '.bin', 'code-audit')).toBe(sp.pinnedBin);
  });

  it('pins the warm to the plugin version, never @latest', () => {
    const sp = scratchPlugin('9.9.9');
    const { hook, fake } = scratchHook(sp);
    hook.warm();
    expect(fake.calls[0].args).toContain('code-auditor-mcp@9.9.9');
    // An unreadable manifest warms nothing: @latest could pin a different version
    // than the resolver's fallback would fetch.
    const noManifest = scratchHook(scratchPlugin(null));
    expect(noManifest.hook.warm()).toBe(0);
    expect(noManifest.fake.calls).toHaveLength(0);
  });

  it('short-circuits when already installed (no re-check on a warm session)', () => {
    const sp = scratchPlugin();
    seedPinned(sp.pinnedBin);
    const { hook, fake } = scratchHook(sp);
    expect(hook.warm()).toBe(0);
    expect(fake.calls).toHaveLength(0);
    expect(readLog(sp.logFile)).toContain('[code-auditor] HOOK RAN');
  });

  it('is silent on failure — no stdout/stderr, exit 0, even when the install cannot start', () => {
    const sp = scratchPlugin();
    const fake = fakeHookDeps({ env: { CLAUDE_PLUGIN_ROOT: sp.pluginRoot, XDG_CACHE_HOME: sp.cacheRoot } });
    fake.deps.spawnDetached = () => {
      throw new Error('spawn npm ENOENT');
    };
    expect(createHook(fake.deps).warm()).toBe(0);
    expect(fake.stdout()).toBe('');
    expect(fake.stderr()).toBe('');
  });

  it('uses --prefer-offline so a warm cache is a cache hit, not a re-check', () => {
    const sp = scratchPlugin();
    const { hook, fake } = scratchHook(sp);
    hook.warm();
    expect(fake.calls[0].args).toEqual([
      'install', '--prefer-offline', '--prefix', hook.pinDir(), 'code-auditor-mcp@9.9.9',
      '--no-audit', '--no-fund', '--ignore-scripts', '--silent',
    ]);
  });
});

describe('MCP server config — deliberately no .mcp.json', () => {
  it('does NOT bundle an .mcp.json (skill + CLI path; standalone server for shell-less hosts)', () => {
    expect(existsSync(resolve(PLUGIN_DIR, '.mcp.json'))).toBe(false);
  });
});


/** The wrapper scripts hooks.json invokes, and the hook.mjs entry each one execs. */
const WRAPPERS = [
  ['hook-audit.sh', 'audit'],
  ['hook-self-audit.sh', 'self-audit'],
  ['hook-warm.sh', 'warm'],
  ['hook-drift-check.sh', 'drift-check'],
] as const;

/**
 * A scratch plugin in the overlay fs: `<tmp>/plugin` with the override sentinel
 * and a manifest at `version` (none when null), a cache root, and a project dir.
 */
function scratchPlugin(version: string | null = '9.9.9') {
  const tmp = mkdtempSync(join(tmpdir(), 'code-auditor-hook-'));
  const pluginRoot = join(tmp, 'plugin');
  const cacheRoot = join(tmp, 'cache');
  const projectRoot = join(tmp, 'project');
  mkdirSync(join(pluginRoot, 'scripts'), { recursive: true });
  writeFileSync(join(pluginRoot, PLUGIN_SENTINEL), '');
  mkdirSync(join(pluginRoot, '.claude-plugin'), { recursive: true });
  if (version !== null) {
    writeFileSync(join(pluginRoot, '.claude-plugin', 'plugin.json'), JSON.stringify({ version }));
  }
  mkdirSync(projectRoot, { recursive: true });
  const pinnedBin = join(cacheRoot, 'code-auditor', 'cli', version ?? '', 'node_modules', '.bin', 'code-audit');
  const logFile = join(cacheRoot, HOOK_LOG_DIR_TAIL, HOOK_LOG_FILE);
  return { tmp, pluginRoot, cacheRoot, projectRoot, pinnedBin, logFile };
}

/** Seed an executable at the pinned-install path (the path is its version guarantee). */
function seedPinned(pinnedBin: string): void {
  mkdirSync(dirname(pinnedBin), { recursive: true });
  writeFileSync(pinnedBin, '');
  chmodSync(pinnedBin, 0o755);
}

/** A hook bound to a scratch plugin, with fake programs. */
function scratchHook(
  sp: ReturnType<typeof scratchPlugin>,
  opts: { programs?: Record<string, FakeProgram>; stdin?: string; env?: Record<string, string | undefined> } = {},
) {
  const fake = fakeHookDeps({
    env: {
      CLAUDE_PLUGIN_ROOT: sp.pluginRoot,
      CLAUDE_PROJECT_DIR: sp.projectRoot,
      XDG_CACHE_HOME: sp.cacheRoot,
      ...(opts.env ?? {}),
    },
    programs: opts.programs ?? {},
    stdin: opts.stdin,
  });
  return { hook: createHook(fake.deps), fake };
}

const readLog = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf-8') : '');
const editEvent = (file: string): string => JSON.stringify({ tool_input: { file_path: file } });

describe('Hook wrapper scripts (hook-*.sh)', () => {
  for (const [script, hookName] of WRAPPERS) {
    it(`${script} exists, is executable, and execs hook.mjs ${hookName} from its own directory`, () => {
      const scriptPath = resolve(PLUGIN_DIR, 'scripts', script);
      expect(() => accessSync(scriptPath, fsConstants.X_OK)).not.toThrow();
      const content = readFileSync(scriptPath, 'utf-8');
      // Located from the wrapper's own path — never from a host variable.
      expect(content).toContain(`exec node "$(dirname "$0")/hook.mjs" ${hookName} "$@"`);
      expect(content).not.toContain('CLAUDE_PLUGIN_ROOT');
    });
  }

  it('hook.mjs imports nothing but node: builtins and its generated sibling (ships without dist/)', () => {
    const content = readFileSync(resolve(PLUGIN_DIR, 'scripts', 'hook.mjs'), 'utf-8');
    const specifiers = [...content.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const spec of specifiers) {
      expect(spec === './hook-log-path.mjs' || spec.startsWith('node:'), spec).toBe(true);
    }
  });

  it('an unknown hook name is refused loudly (non-zero, stderr)', () => {
    const fake = fakeHookDeps();
    expect(createHook(fake.deps).main(['nope'])).toBe(1);
    expect(fake.stderr()).toContain('unknown hook');
  });
});

describe('Audit hook (hook.mjs audit)', () => {
  it('runs `code-audit changed --stdin --json -p <project>` on the edited file in hook mode', () => {
    const sp = scratchPlugin();
    seedPinned(sp.pinnedBin);
    const file = join(sp.projectRoot, 'src', 'index.ts');
    const { hook, fake } = scratchHook(sp, { programs: { [sp.pinnedBin]: exits(0) }, stdin: editEvent(file) });
    expect(hook.main(['audit'])).toBe(0);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].cmd).toBe(sp.pinnedBin);
    expect(fake.calls[0].args).toEqual(['changed', '--stdin', '--json', '-p', sp.projectRoot]);
    expect(fake.calls[0].input).toBe(`${file}\n`);
    expect(fake.calls[0].env?.CODE_AUDITOR_HOOK).toBe('1');
    expect(fake.stderr()).toBe('');
  });

  it('accepts tool_input.path as well as tool_input.file_path, and no-ops on a missing or malformed event', () => {
    const sp = scratchPlugin();
    seedPinned(sp.pinnedBin);
    const file = join(sp.projectRoot, 'a.ts');
    const viaPath = scratchHook(sp, { programs: { [sp.pinnedBin]: exits(0) }, stdin: JSON.stringify({ tool_input: { path: file } }) });
    expect(viaPath.hook.main(['audit'])).toBe(0);
    expect(viaPath.fake.calls[0].input).toBe(`${file}\n`);
    for (const stdin of ['', 'not json', '{}', JSON.stringify({ tool_input: { file_path: 42 } })]) {
      const { hook, fake } = scratchHook(sp, { stdin });
      expect(hook.main(['audit'])).toBe(0);
      expect(fake.calls).toHaveLength(0);
    }
  });

  it('reports a broken CLI to the hook log but never blocks the edit (Spec 68 §hook-contract)', () => {
    // A non-zero CLI exit that isn't a finding (2) is a real failure — it is
    // written to the hook log — but the hook still exits 0: a hook that can fail
    // the edit is worse than one that reports nothing (Spec 68 §hook-contract).
    const sp = scratchPlugin();
    seedPinned(sp.pinnedBin);
    const { hook, fake } = scratchHook(sp, {
      programs: { [sp.pinnedBin]: exits(1, '', 'boom: unknown option\n') },
      stdin: editEvent(join(sp.projectRoot, 'src', 'index.ts')),
    });
    expect(hook.main(['audit'])).toBe(0);
    expect(fake.stderr()).toBe('');
    const log = readLog(sp.logFile);
    expect(log).toContain('HOOK BROKEN: code-audit exited 1 (neither clean nor a finding)');
    // The CLI's own stderr is routed to the hook log, never to the host.
    expect(log).toContain('boom: unknown option');
    expect(log).not.toContain('HOOK RAN');
  });

  it('a CLI that cannot start at all is a broken hook too (logged, exit 0)', () => {
    const sp = scratchPlugin();
    seedPinned(sp.pinnedBin);
    const { hook, fake } = scratchHook(sp, { stdin: editEvent(join(sp.projectRoot, 'x.ts')) });
    expect(hook.main(['audit'])).toBe(0);
    expect(fake.stderr()).toBe('');
    expect(readLog(sp.logFile)).toContain('HOOK BROKEN: code-audit exited 127');
  });

  it('pins to a compatible CLI: an incompatible one is refused (logged) and never run', () => {
    const sp = scratchPlugin('9.9.9');
    const stale = join(sp.tmp, 'bin', 'code-audit');
    mkdirSync(dirname(stale), { recursive: true });
    writeFileSync(stale, '');
    chmodSync(stale, 0o755);
    const ran: string[][] = [];
    const { hook, fake } = scratchHook(sp, {
      env: { PATH: dirname(stale) },
      programs: {
        npm: exits(1),
        'code-audit': (args) => (ran.push(args), { status: 0, stdout: args.includes('--version') ? '9.9.8\n' : '' }),
        npx: (args) => (ran.push(args), { status: 0, stdout: '' }),
      },
      stdin: editEvent(join(sp.projectRoot, 'x.ts')),
    });
    expect(hook.main(['audit'])).toBe(0);
    expect(fake.stderr()).toBe('');
    // Only --version probes ran; the audit itself never did.
    expect(ran.every((a) => a.includes('--version'))).toBe(true);
    expect(readLog(sp.logFile)).toContain('cannot verify CLI version');
  });

  it('is a no-op for an edit outside CLAUDE_PROJECT_DIR (Spec 35 item 9)', () => {
    const sp = scratchPlugin();
    seedPinned(sp.pinnedBin);
    const { hook, fake } = scratchHook(sp, { stdin: editEvent('/somewhere/else/x.ts') });
    expect(hook.main(['audit'])).toBe(0);
    expect(fake.calls).toHaveLength(0);
  });

  it('resolves a relative edited path against the cwd before the project check', () => {
    const sp = scratchPlugin();
    seedPinned(sp.pinnedBin);
    mkdirSync(join(sp.projectRoot, 'src'), { recursive: true });
    const fake = fakeHookDeps({
      env: { CLAUDE_PLUGIN_ROOT: sp.pluginRoot, CLAUDE_PROJECT_DIR: sp.projectRoot, XDG_CACHE_HOME: sp.cacheRoot },
      programs: { [sp.pinnedBin]: exits(0) },
      cwd: sp.projectRoot,
      stdin: editEvent('src/a.ts'),
    });
    expect(createHook(fake.deps).main(['audit'])).toBe(0);
    // The relative path is what the CLI receives (it resolves it the same way).
    expect(fake.calls[0].input).toBe('src/a.ts\n');
    // A relative path whose directory does not exist cannot be inside the project.
    const missing = fakeHookDeps({
      env: { CLAUDE_PLUGIN_ROOT: sp.pluginRoot, CLAUDE_PROJECT_DIR: sp.projectRoot, XDG_CACHE_HOME: sp.cacheRoot },
      programs: { [sp.pinnedBin]: exits(0) },
      cwd: sp.projectRoot,
      stdin: editEvent('nope/a.ts'),
    });
    expect(createHook(missing.deps).main(['audit'])).toBe(0);
    expect(missing.calls).toHaveLength(0);
  });

  it('omits -p when CLAUDE_PROJECT_DIR is unset (no project scoping)', () => {
    const sp = scratchPlugin();
    seedPinned(sp.pinnedBin);
    const { hook, fake } = scratchHook(sp, {
      env: { CLAUDE_PROJECT_DIR: undefined },
      programs: { [sp.pinnedBin]: exits(0) },
      stdin: editEvent('/anywhere/x.ts'),
    });
    expect(hook.main(['audit'])).toBe(0);
    expect(fake.calls[0].args).toEqual(['changed', '--stdin', '--json']);
  });
});

/**
 * PostToolUse finding channel — behavioural. A PostToolUse hook's feedback on
 * exit 2 is stderr (stdout is discarded), so the finding the CLI writes to
 * stdout must be re-emitted to stderr before the hook propagates exit 2 —
 * otherwise the finding is lost and Claude reports an empty-stderr block.
 *
 * This runs each hook against a stub CLI that writes a known marker to stdout
 * and exits 2. The stub is seeded at the version-pinned install path, so
 * resolveCodeAudit returns it via resolvePinnedBin and assertCompatible
 * short-circuits (the path is the version guarantee) — the stub needs no
 * `--version` handling. CLAUDE_PLUGIN_ROOT points at a scratch plugin (the only
 * thing pluginRoot() requires is scripts/hook.mjs) so resolution never sees this
 * checkout's dist/ sibling.
 */
describe('Finding channel (exit 2 → stderr)', () => {
  const MARKER = '__HOOK_FINDING_MARKER__';
  const TEST_VERSION = '0.0.0-test';

  function runHook(hookName: string, relativeFilePath: string) {
    const sp = scratchPlugin(TEST_VERSION);
    mkdirSync(join(sp.projectRoot, dirname(relativeFilePath)), { recursive: true });
    seedPinned(sp.pinnedBin);
    const { hook, fake } = scratchHook(sp, {
      programs: { [sp.pinnedBin]: exits(2, `${MARKER}\n`) },
      stdin: editEvent(join(sp.projectRoot, relativeFilePath)),
    });
    return { status: hook.main([hookName]), stderr: fake.stderr(), logFile: sp.logFile };
  }

  it('each PostToolUse hook surfaces its finding to stderr and exits 2', () => {
    const cases: Array<[string, string]> = [
      ['audit', 'src/index.ts'],
      ['self-audit', 'src/analyzers/foo.ts'],
    ];
    for (const [hookName, rel] of cases) {
      const { status, stderr, logFile } = runHook(hookName, rel);
      expect(status, `${hookName} exit code`).toBe(2);
      expect(stderr, `${hookName} stderr`).toBe(`${MARKER}\n`);

      // The finding must also reach the hook log — surfacing to Claude with no
      // log trace breaks the write/read symmetry (src/hookLog.ts).
      const log = readLog(logFile);
      expect(log, `${hookName} hook log`).toContain(`[code-auditor] FINDING: ${MARKER}`);
      expect(log, `${hookName} hook log`).toContain('[code-auditor] HOOK RAN');
    }
  });
});

describe('Self-audit hook (hook.mjs self-audit)', () => {
  function selfAudit(rel: string, exitCode = 0) {
    const sp = scratchPlugin();
    seedPinned(sp.pinnedBin);
    const { hook, fake } = scratchHook(sp, {
      programs: { [sp.pinnedBin]: exits(exitCode) },
      stdin: editEvent(join(sp.projectRoot, rel)),
    });
    return { status: hook.main(['self-audit']), fake, sp };
  }

  it('runs `code-audit self-audit --stdin --json -p <project>` on production analyzer/language source', () => {
    for (const rel of ['src/analyzers/a.ts', 'src/languages/go/GoAdapter.ts']) {
      const { status, fake, sp } = selfAudit(rel);
      expect(status).toBe(0);
      expect(fake.calls[0].args).toEqual(['self-audit', '--stdin', '--json', '-p', sp.projectRoot]);
      expect(fake.calls[0].input).toBe(`${join(sp.projectRoot, rel)}\n`);
    }
  });

  it('is a no-op outside the self-audit scope (other src, tests, fixtures, ruleRegistry.ts)', () => {
    for (const rel of [
      'src/cli.ts',
      'src/analyzers/__tests__/a.ts',
      'src/analyzers/a.test.ts',
      'src/languages/b.spec.ts',
      'src/analyzers/fixtures/c.ts',
      'src/analyzers/ruleRegistry.ts',
    ]) {
      const { status, fake } = selfAudit(rel);
      expect(status, rel).toBe(0);
      expect(fake.calls, rel).toHaveLength(0);
    }
  });

  it('logs a broken self-audit and exits 0', () => {
    const { status, fake, sp } = selfAudit('src/analyzers/a.ts', 3);
    expect(status).toBe(0);
    expect(fake.stderr()).toBe('');
    expect(readLog(sp.logFile)).toContain('HOOK BROKEN: self-audit exited 3');
  });
});

describe('Hook compatibility pin (assertCompatible)', () => {
  function assertWith(pluginVersion: string, cliVersion: string | null) {
    const sp = scratchPlugin(pluginVersion);
    const cli = join(sp.tmp, 'cli');
    const { hook } = scratchHook(sp, { programs: { [cli]: reportsVersion(cliVersion) } });
    return { ok: hook.assertCompatible([cli]), log: readLog(sp.logFile) };
  }

  it('compares semvers, not the full --version banner', () => {
    // The `--version` output carries a "(sqlite: …)" suffix, so the pin must
    // extract a bare semver before comparing against the manifest version.
    expect(semverOf('9.9.9 (sqlite: node-sqlite)')).toBe('9.9.9');
    expect(semverOf('code-audit 1.2.3-rc.1\nmore')).toBe('1.2.3-rc.1');
    expect(semverOf('no version here')).toBe('');
    expect(assertWith('9.9.9', '9.9.9 (sqlite: node-sqlite)').ok).toBe(true);
  });

  it('fails loudly when a version cannot be determined (never trusts an unidentified binary)', () => {
    const { ok, log } = assertWith('9.9.9', null);
    expect(ok).toBe(false);
    expect(log).toContain('cannot verify CLI version');
    expect(log).toContain('refusing to run an unidentified binary');
  });

  it('names both versions on a mismatch', () => {
    const { ok, log } = assertWith('9.9.9', '1.0.0');
    expect(ok).toBe(false);
    expect(log).toContain('version mismatch: plugin 9.9.9 vs CLI 1.0.0');
  });

  it('trusts the pinned install by its path (no --version round-trip)', () => {
    const sp = scratchPlugin('9.9.9');
    const { hook, fake } = scratchHook(sp);
    expect(hook.assertCompatible([sp.pinnedBin])).toBe(true);
    expect(fake.calls).toHaveLength(0);
  });

  it('installs the pinned package to a deterministic dir and invokes it by absolute path (not npx)', () => {
    // The shadowing fix: npx -p puts the package bin on PATH where a same-named
    // global shim shadows it. resolvePinnedBin must npm-install to pinDir and
    // return node_modules/.bin/code-audit, so PATH is never consulted.
    const sp = scratchPlugin('9.9.9');
    const { hook, fake } = scratchHook(sp, { programs: { npm: exits(0) } });
    expect(hook.resolvePinnedBin()).toBe(sp.pinnedBin);
    expect(fake.calls[0].cmd).toBe('npm');
    expect(fake.calls[0].args).toEqual(expect.arrayContaining(['install', '--prefer-offline', '--prefix', '--ignore-scripts']));
  });

  it('pinDir keys the install by version so a plugin update installs a fresh copy', () => {
    const a = scratchHook(scratchPlugin('9.9.9'), { env: { XDG_CACHE_HOME: '/c' } }).hook.pinDir();
    const b = scratchHook(scratchPlugin('9.9.10'), { env: { XDG_CACHE_HOME: '/c' } }).hook.pinDir();
    expect(a).toBe('/c/code-auditor/cli/9.9.9');
    expect(b).toBe('/c/code-auditor/cli/9.9.10');
  });

  it('self-locates the plugin root from its own path, honoring CLAUDE_PLUGIN_ROOT only as a validated override', () => {
    const sp = scratchPlugin();
    const own = join(sp.tmp, 'own-plugin', 'scripts');
    const withOverride = fakeHookDeps({ env: { CLAUDE_PLUGIN_ROOT: sp.pluginRoot }, scriptDir: own });
    expect(createHook(withOverride.deps).pluginRoot()).toBe(sp.pluginRoot);
    for (const bogus of [undefined, '', '/nonexistent/plugin', sp.tmp]) {
      const fake = fakeHookDeps({ env: { CLAUDE_PLUGIN_ROOT: bogus }, scriptDir: own });
      expect(createHook(fake.deps).pluginRoot(), String(bogus)).toBe(join(sp.tmp, 'own-plugin'));
    }
  });
});

describe('Skill file (SKILL.md)', () => {
  const content = readFileSync(
    resolve(PLUGIN_DIR, 'skills', 'code-auditor', 'SKILL.md'),
    'utf-8',
  );

  it('has YAML frontmatter with description', () => {
    expect(content).toMatch(/^---\n/);
    expect(content).toContain('description:');
  });

  it('references search tool', () => {
    expect(content).toContain('search');
  });

  it('references audit tool', () => {
    expect(content).toContain('audit');
  });

  it('references config rules-list', () => {
    expect(content).toContain('config');
    expect(content).toContain('rules-list');
  });

  it('references next-file (the file-by-file remediation loop)', () => {
    expect(content).toContain('next-file');
  });

  it('teaches hook feedback interpretation', () => {
    expect(content).toContain('hook');
  });

  it('references definition tool', () => {
    expect(content).toContain('definition');
  });
});

/**
 * Spec 46 R1 (extended by Spec 54, then by the advisory→high rename) — guard the
 * skill docs against re-teaching a reverted gate model.
 *
 * Three reversions are guarded here. Spec 45 reverted the per-rule `gating: true`
 * opt-in, the binary (severity-free) gate, and diff-scoped enforcement. Spec 54
 * then removed the configurable gate (`gateSeverities`), per-path severity
 * capping (`severityOverrides`), and the `warning`/`suggestion` vocabulary —
 * every reading is now `critical`, `severe`, or `high`, and every one of them
 * blocks. Spec 54's own third-tier name `advisory` was later renamed to `high`
 * because "advisory" read as optional — the same failure mode the rename was
 * meant to eliminate — so `advisory` is a reverted phrase too. The skill files
 * are what a consuming agent reads to learn how the gate behaves, so drift here
 * is the highest-leverage place a reverted model could survive. This test fails
 * if any of the three skill files re-mentions a reverted model, so the docs and
 * the code cannot silently diverge again.
 */
describe('Skill gate-model drift guard (Spec 46 R1)', () => {
  const SKILL_FILES = ['SKILL.md', 'SKILL-RULE-KINDS.md', 'SKILL-SEARCH.md'];
  const SKILL_DIR = resolve(PLUGIN_DIR, 'skills', 'code-auditor');

  // Phrases that describe a reverted gate model. Each is a specific claim a
  // consuming agent would act on wrongly. Kept as literal substrings so the test
  // fails on the exact regression, not on fuzzy prose. (The bare words
  // "per-rule" and "severity" are deliberately NOT here: the corrected docs
  // legitimately say "there is no per-rule opt-in" and "severity is urgency",
  // and those negations must pass.)
  const REVERTED_PHRASES = [
    'gating: true', // the per-rule opt-in (removed — every rule gates)
    'gating:true',
    'pass the gate', // warnings/suggestions "pass the gate" (removed — every severity gates)
    'regardless of severity', // binary gate (removed — severity decides)
    'per-rule gating', // per-rule gating flag (removed)
    'per-rule flag', // per-rule gating flag (removed)
    'gateSeverities', // the configurable gate (Spec 54 — removed)
    'severityOverrides', // per-path severity capping (Spec 54 — removed)
    'advisory', // Spec 54's third-tier name (renamed to `high` — it read as optional)
  ];

  for (const file of SKILL_FILES) {
    it(`${file} does not teach the reverted gate model`, () => {
      const content = readFileSync(resolve(SKILL_DIR, file), 'utf-8');
      for (const phrase of REVERTED_PHRASES) {
        expect(
          content.toLowerCase().includes(phrase.toLowerCase()),
          `${file} re-mentions the reverted gate model: "${phrase}". ` +
            'Spec 45 reverted the per-rule gate and Spec 54 removed the ' +
            'configurable gate and the warning/suggestion vocabulary — every ' +
            'reading is critical, severe, or high, every severity blocks, and ' +
            'enforcement is not diff-scoped.',
        ).toBe(false);
      }
    });
  }

  it('SKILL.md teaches the current gate model', () => {
    const content = readFileSync(resolve(SKILL_DIR, 'SKILL.md'), 'utf-8');
    // Every severity is gating, not per-rule, and explicitly not diff-scoped.
    expect(content).toContain('not diff-scoped');
    expect(content).toContain('no non-blocking severity tier');
    // All three severities name themselves as gating readings.
    expect(content).toContain('critical');
    expect(content).toContain('severe');
    expect(content).toContain('high');
  });
});

/**
 * The source-file extension scope in hook.mjs (`SOURCE_EXTENSIONS`) is the second
 * place an extension list lives (the first is the language registry, via
 * `getSourceExtensions()`). It must be a fast no-op guard — skipping the CLI
 * spin-up on a prose edit — and NOT a correctness gate, so a mismatch in either
 * direction is harmless. But a *persistent* mismatch is board row 8's failure
 * mode (a hand-maintained list drifting from the registry), so this pins the
 * list to `getSourceExtensions()` exactly: adding a parser to the registry fails
 * here until the list is updated, and dropping an extension from the registry
 * fails here too.
 */
describe('Source-file extension scope (hook.mjs SOURCE_EXTENSIONS)', () => {
  it('scopes to exactly the extensions the CLI audits (registry + raw + style-markup)', () => {
    initializeLanguages();
    const expected = [...getSourceExtensions()].sort();
    expect([...SOURCE_EXTENSIONS].sort()).toEqual(expected);
  });

  it('audits dotenv files by name, as the CLI discovers them (isEnvFileName)', () => {
    for (const f of ['/p/.env', '/p/backend/.env.test', '/p/infra/prod/configmap.env', 'C:\\p\\.env.local']) {
      expect(isAuditedSourceFile(f), f).toBe(isEnvFileName(f.split(/[\\/]/).pop() ?? ''));
      expect(isAuditedSourceFile(f), f).toBe(true);
    }
    for (const f of ['/p/.envrc', '/p/environment.md', '/p/README.md']) expect(isAuditedSourceFile(f), f).toBe(false);
  });

  it('exits 0 (a no-op), never the loud exit-1, on a non-source file — the CLI never starts', () => {
    const sp = scratchPlugin();
    seedPinned(sp.pinnedBin);
    for (const rel of ['README.md', 'notes.txt', 'ci.yml', 'Makefile']) {
      const { hook, fake } = scratchHook(sp, { stdin: editEvent(join(sp.projectRoot, rel)) });
      expect(hook.main(['audit']), rel).toBe(0);
      expect(fake.calls, rel).toHaveLength(0);
    }
  });
});

/**
 * The shipped plugin manifest (`.claude-plugin/manifest.json`) is the anchor for
 * install-versus-source drift detection (board row 7): it records the sha256 of
 * every plugin file as built, and `hook-drift-check.sh` re-hashes the installed
 * files against it at SessionStart. This test pins the manifest to the source
 * tree — a file that drifts (in either the manifest or the file) fails here — so
 * a stale committed manifest cannot silently ship.
 */
describe('Shipped plugin manifest (manifest.json)', () => {
  const manifestPath = resolve(PLUGIN_DIR, '.claude-plugin', 'manifest.json');
  const manifest = loadJson(manifestPath);

  it('carries the package version', () => {
    const pkg = loadJson(resolve(__dirname, '..', 'package.json'));
    expect(manifest.version).toBe(pkg.version);
  });

  it('lists every shipped plugin file except itself, with the correct sha256', () => {
    const expected: Record<string, string> = {};
    const walk = (dir: string, base: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.DS_Store') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full, base);
        else if (entry.isFile()) {
          if (full === manifestPath) continue; // a manifest cannot checksum itself
          const rel = relative(base, full).split('/').join('/');
          expected[rel] = createHash('sha256').update(readFileSync(full)).digest('hex');
        }
      }
    };
    walk(PLUGIN_DIR, PLUGIN_DIR);
    expect(manifest.files).toEqual(expected);
  });
});

/**
 * The SessionStart drift-check hook (hook.mjs drift-check) — non-blocking, like
 * the warm hook, and the detection half of board row 7's fix. It must never fail
 * the session, and it must warn (not block) when an installed file diverges from
 * the shipped manifest.
 */
describe('SessionStart drift-check hook (hook.mjs drift-check)', () => {
  const hooks = loadJson(resolve(PLUGIN_DIR, 'hooks', 'hooks.json'));

  /** A scratch plugin with two files and a manifest of their sha256s. */
  function installed() {
    const sp = scratchPlugin();
    const files: Record<string, string> = {};
    for (const [rel, body] of [['scripts/a.sh', 'echo a\n'], ['skills/x/SKILL.md', '# x\n']]) {
      mkdirSync(dirname(join(sp.pluginRoot, rel)), { recursive: true });
      writeFileSync(join(sp.pluginRoot, rel), body);
      files[rel] = createHash('sha256').update(body).digest('hex');
    }
    writeFileSync(join(sp.pluginRoot, '.claude-plugin', 'manifest.json'), JSON.stringify({ version: '9.9.9', files }));
    return sp;
  }

  it('registers a SessionStart drift-check command', () => {
    const entry = hooks.hooks.SessionStart[0];
    const commands = entry.hooks.map((h: any) => h.command);
    expect(commands.some((c: string) => c.includes('hook-drift-check.sh'))).toBe(true);
  });

  it('guards an unset CLAUDE_PLUGIN_ROOT by failing loudly (stderr + non-zero)', () => {
    const command = hooks.hooks.SessionStart[0].hooks
      .map((h: any) => h.command)
      .find((c: string) => c.includes('hook-drift-check.sh'));
    expect(command).toContain('[ -z "${CLAUDE_PLUGIN_ROOT}" ]');
    expect(command).toContain('exit 1');
    expect(command).toContain('>&2');
    expect(command).toContain('hook.log');
    expect(command).toContain('HOOK NOT RUNNING');
    expect(command).toContain('"${CLAUDE_PLUGIN_ROOT}"/scripts/hook-drift-check.sh');
  });

  it('is quiet when every installed file matches the shipped manifest (sha256)', () => {
    const sp = installed();
    const { hook, fake } = scratchHook(sp);
    expect(hook.driftCheck()).toBe(0);
    expect(fake.stderr()).toBe('');
  });

  it('warns (not blocks) on drift, naming each changed or missing file', () => {
    const sp = installed();
    writeFileSync(join(sp.pluginRoot, 'scripts', 'a.sh'), 'echo changed\n');
    writeFileSync(join(sp.pluginRoot, 'skills', 'x', 'SKILL.md'), '');
    const manifest = JSON.parse(readFileSync(join(sp.pluginRoot, '.claude-plugin', 'manifest.json'), 'utf-8'));
    manifest.files['scripts/gone.sh'] = 'deadbeef';
    writeFileSync(join(sp.pluginRoot, '.claude-plugin', 'manifest.json'), JSON.stringify(manifest));
    const { hook, fake } = scratchHook(sp);
    expect(hook.driftCheck()).toBe(0);
    expect(fake.stderr()).toContain('installed plugin differs from shipped 9.9.9 in 3 file(s)');
    expect(fake.stderr()).toContain('reinstall');
    expect(fake.stderr()).toContain('  - scripts/a.sh\n');
    expect(fake.stderr()).toContain('  - scripts/gone.sh (missing)\n');
  });

  it('never fails the session — always exits 0 (no manifest, unreadable manifest, flattened manifest)', () => {
    const none = scratchPlugin();
    expect(scratchHook(none).hook.driftCheck()).toBe(0);
    const bad = scratchPlugin();
    writeFileSync(join(bad.pluginRoot, '.claude-plugin', 'manifest.json'), '{not json');
    const badHook = scratchHook(bad);
    expect(badHook.hook.driftCheck()).toBe(0);
    expect(badHook.fake.stderr()).toBe('');
    const flat = scratchPlugin();
    writeFileSync(join(flat.pluginRoot, 'manifest.json'), JSON.stringify({ version: '1.0.0', files: { 'missing.txt': 'x' } }));
    const flatHook = scratchHook(flat);
    expect(flatHook.hook.driftCheck()).toBe(0);
    expect(flatHook.fake.stderr()).toContain('missing.txt (missing)');
  });

  it('the shipped plugin passes its own drift check', () => {
    const fake = fakeHookDeps({ env: { XDG_CACHE_HOME: mkdtempSync(join(tmpdir(), 'drift-')) } });
    expect(createHook(fake.deps).driftCheck()).toBe(0);
    expect(fake.stderr()).toBe('');
  });
});

/**
 * Symmetric resolution (Spec 68 §hook-contract, extended). Every hook that can
 * write a "hook not running" condition — its `hooks.json` guard fires when
 * `CLAUDE_PLUGIN_ROOT` is unset — must also write the positive `HOOK RAN` record
 * on a completed run, so the reader (`src/hookLog.ts`) can resolve the condition
 * when the hook recovers. A writer that logs the condition but never the success
 * leaves a recovered hook permanently "not running": the reader resolves by
 * newest-record order, and without a newer `HOOK RAN` the stale condition never
 * clears. This pins all four hooks to the positive record.
 *
 * The two PostToolUse hooks write `HOOK RAN` only on exit 0 or 2 (the CLI actually
 * ran); the two SessionStart hooks never exit non-zero, so every path is a
 * completed run and the record is written unconditionally.
 */
describe('Hook success-record symmetry (HOOK RAN)', () => {
  const CASES = [
    ['audit', 'src/index.ts', 'exit 0 or 2 after the audit completes'],
    ['self-audit', 'src/analyzers/a.ts', 'exit 0 or 2 after the self-audit completes'],
    ['warm', '', 'every path (it never exits non-zero)'],
    ['drift-check', '', 'every path (it never exits non-zero)'],
  ] as const;

  for (const [hookName, rel, when] of CASES) {
    it(`${hookName} writes HOOK RAN (${when})`, () => {
      const sp = scratchPlugin();
      seedPinned(sp.pinnedBin);
      const { hook } = scratchHook(sp, {
        programs: { [sp.pinnedBin]: exits(0) },
        stdin: rel ? editEvent(join(sp.projectRoot, rel)) : undefined,
      });
      expect(hook.main([hookName])).toBe(0);
      expect(readLog(sp.logFile)).toMatch(/^\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z\] \[code-auditor\] HOOK RAN$/m);
    });
  }

  it('a broken CLI run does NOT write HOOK RAN (the condition stays live)', () => {
    const sp = scratchPlugin();
    seedPinned(sp.pinnedBin);
    const { hook } = scratchHook(sp, {
      programs: { [sp.pinnedBin]: exits(1) },
      stdin: editEvent(join(sp.projectRoot, 'src', 'index.ts')),
    });
    expect(hook.main(['audit'])).toBe(0);
    expect(readLog(sp.logFile)).not.toContain('HOOK RAN');
  });
});
