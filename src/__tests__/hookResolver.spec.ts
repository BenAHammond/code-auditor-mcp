/**
 * Spec 59 — pinned-install fallback fix contract for `resolveCodeAudit`.
 *
 *   - **positive** — in a marketplace layout (plugin/ only, no sibling `dist/`, no
 *     project-local or global `code-audit`), `resolveCodeAudit` installs the
 *     pinned package to a deterministic dir and emits its `node_modules/.bin/
 *     code-audit` by absolute path — never an `npx … code-audit` command that a
 *     same-named binary earlier in PATH would shadow.
 *   - **guard**     — a bundled sibling (`<plugin>/../dist/cli.js`) that reports
 *     the manifest version is still preferred, so npm installs keep their fast
 *     path (nothing is trusted on presence alone).
 *   - **compatible** — a global `code-audit` on PATH that reports the manifest
 *     version is still used when the pinned install cannot complete (a
 *     version-matched local install keeps its fast path when the registry is
 *     unreachable).
 *   - **stale**    — a bundled sibling whose `--version` does not match the
 *     manifest is skipped with a one-line warn and falls through to the pinned
 *     install; a stale global is likewise warned and skipped (only reachable when
 *     the pin also fails), ending at the last-ditch npx command.
 *   - **install-failure** — when the pinned install cannot complete, resolution
 *     emits a last-ditch `npx` command (that `assertCompatible` will reject) —
 *     never an empty command.
 *   - **absence**   — an unreadable manifest still yields a well-formed command
 *     (`@latest`) that `assertCompatible` will reject, never an empty command or a
 *     `^` range.
 *
 * These run the shipped `plugin/scripts/hook.mjs` in-process: the plugin layout
 * lives in the overlay filesystem and every process it would start (`npm`, a
 * candidate's `--version`) is a fake program (test/hermetic/hook.ts).
 */

import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHook } from '../../plugin/scripts/hook.mjs';
import { fakeHookDeps, reportsVersion, exits, type FakeProgram } from '../../test/hermetic/hook.js';

interface Layout {
  /** base dir containing plugin/ and (optionally) dist/ */
  base: string;
  /** a bin dir for PATH (optionally holding a fake `code-audit`) */
  bin: string;
  /** a controlled cache root set as XDG_CACHE_HOME so pinDir is assertable */
  cache: string;
  /** the fake executables the hook may start */
  programs: Record<string, FakeProgram>;
}

/** Build a plugin layout. `manifest` is written to plugin/.claude-plugin/plugin.json
 * (unless null). `siblingVersion` adds base/dist/cli.js reporting that version (the
 * bundled sibling). `globalVersion` adds a `code-audit` on PATH reporting that
 * version. `npmExitCode` controls the fake npm's exit (default 0), so a failed
 * install can be simulated. */
function setup(opts: {
  manifest: string | null;
  siblingVersion?: string;
  globalVersion?: string;
  npmExitCode?: number;
}): Layout {
  const base = mkdtempSync(join(tmpdir(), 'ca-hook-'));
  const plugin = join(base, 'plugin');
  mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
  mkdirSync(join(plugin, 'scripts'), { recursive: true });
  // The sentinel that makes this dir a valid CLAUDE_PLUGIN_ROOT override.
  writeFileSync(join(plugin, 'scripts', 'hook.mjs'), '');
  if (opts.manifest !== null) {
    writeFileSync(join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ version: opts.manifest }));
  }
  const programs: Record<string, FakeProgram> = {};
  if (opts.siblingVersion) {
    // A bundled CLI that `cliIsCompatible` version-checks like any other candidate.
    mkdirSync(join(base, 'dist'), { recursive: true });
    writeFileSync(join(base, 'dist', 'cli.js'), '');
    programs[`${plugin}/../dist/cli.js`] = reportsVersion(opts.siblingVersion);
  }
  const bin = mkdtempSync(join(tmpdir(), 'ca-hook-bin-'));
  if (opts.globalVersion) {
    // A global code-audit that the PATH lookup will find.
    writeFileSync(join(bin, 'code-audit'), '');
    chmodSync(join(bin, 'code-audit'), 0o755);
    programs['code-audit'] = reportsVersion(opts.globalVersion);
  }
  // A fake `npm` so resolvePinnedBin can "install" without a real registry.
  programs.npm = exits(opts.npmExitCode ?? 0);
  const cache = mkdtempSync(join(tmpdir(), 'ca-hook-cache-'));
  return { base, bin, cache, programs };
}

/** The absolute bin path the pinned install is expected to emit for `version`. */
function pinnedBin(layout: Layout, version: string): string {
  return join(layout.cache, 'code-auditor', 'cli', version, 'node_modules', '.bin', 'code-audit');
}

/** A hook bound to `layout`: CLAUDE_PLUGIN_ROOT set to the layout's plugin, PATH = its bin. */
function hookFor(layout: Layout, rootOverride: string | null | undefined = join(layout.base, 'plugin'), scriptDir?: string) {
  const env: Record<string, string | undefined> = { XDG_CACHE_HOME: layout.cache, PATH: layout.bin };
  if (rootOverride !== null && rootOverride !== undefined) env.CLAUDE_PLUGIN_ROOT = rootOverride;
  const fake = fakeHookDeps({ env, programs: layout.programs, scriptDir });
  return { hook: createHook(fake.deps), fake };
}

/** Resolve and return the emitted command plus anything written to stderr. */
function resolveDetail(layout: Layout): { stdout: string; stderr: string } {
  const { hook, fake } = hookFor(layout);
  return { stdout: hook.resolveCodeAudit().join(' '), stderr: fake.stderr() };
}

/** Resolve with CLAUDE_PLUGIN_ROOT absent (or set to `bogusRoot`): hook.mjs "lives"
 * in the layout's scripts dir, so pluginRoot() must self-locate. */
function resolveSelfLocating(layout: Layout, bogusRoot?: string): string {
  const { hook } = hookFor(layout, bogusRoot ?? null, join(layout.base, 'plugin', 'scripts'));
  return hook.resolveCodeAudit().join(' ');
}

function resolve(layout: Layout): string {
  return resolveDetail(layout).stdout;
}

/** The hook's diagnostic log under the layout's XDG_CACHE_HOME. */
function hookLog(layout: Layout): string {
  return readFileSync(join(layout.cache, 'code-auditor', 'logs', 'hook.log'), 'utf8');
}

describe('resolveCodeAudit — pinned-install fallback (Spec 59)', () => {
  it('positive: marketplace layout resolves to the pinned install\'s absolute bin path, not an npx command', () => {
    const layout = setup({ manifest: '9.9.9' });
    const { hook, fake } = hookFor(layout);
    const out = hook.resolveCodeAudit().join(' ');
    expect(out).toBe(pinnedBin(layout, '9.9.9'));
    expect(out).not.toContain('npx');
    // The install is the exact pinned version into the deterministic dir.
    const npm = fake.calls.find((c) => c.cmd === 'npm');
    expect(npm?.args).toEqual([
      'install', '--prefer-offline', '--prefix', join(layout.cache, 'code-auditor', 'cli', '9.9.9'),
      'code-auditor-mcp@9.9.9', '--no-audit', '--no-fund', '--ignore-scripts', '--silent',
    ]);
  });

  it('positive: an already-installed pin is used without running npm', () => {
    const layout = setup({ manifest: '9.9.9' });
    const bin = pinnedBin(layout, '9.9.9');
    mkdirSync(join(bin, '..'), { recursive: true });
    writeFileSync(bin, '');
    chmodSync(bin, 0o755);
    const { hook, fake } = hookFor(layout);
    expect(hook.resolveCodeAudit().join(' ')).toBe(bin);
    expect(fake.calls.some((c) => c.cmd === 'npm')).toBe(false);
  });

  it('guard: a bundled sibling reporting the manifest version is still preferred (npm install)', () => {
    const layout = setup({ manifest: '9.9.9', siblingVersion: '9.9.9' });
    // The hook emits `<plugin root>/../dist/cli.js` verbatim.
    expect(resolve(layout)).toBe(`${layout.base}/plugin/../dist/cli.js`);
  });

  it('stale sibling: a mismatched bundled dist/cli.js is skipped with a warn and falls through to the pin', () => {
    const layout = setup({ manifest: '9.9.9', siblingVersion: '9.9.8' });
    const { stdout, stderr } = resolveDetail(layout);
    expect(stdout).toBe(pinnedBin(layout, '9.9.9'));
    // The warn is a diagnostic: it goes to the hook log, not stderr. The hook
    // must never write stderr, so a skipped stale build cannot block the edit.
    expect(stderr).toBe('');
    const log = hookLog(layout);
    expect(log).toContain('warn');
    expect(log).toContain('9.9.8');
  });

  it('order: a successful pinned install shadows a compatible global (pin is tried before PATH)', () => {
    const layout = setup({ manifest: '9.9.9', globalVersion: '9.9.9' });
    // npm exits 0, so the pin succeeds and wins over the version-matched global
    // that the old order would have returned as the PATH fast path.
    expect(resolve(layout)).toBe(pinnedBin(layout, '9.9.9'));
  });

  it('compatible: a global code-audit reporting the manifest version (with a banner suffix) is used when the pin cannot install', () => {
    // The "(sqlite: …)" suffix is what the real CLI prints; semverOf must strip
    // it before comparing — the thing that let the compatibility check go quiet
    // for three releases. A bare "9.9.9" would never exercise that strip.
    const layout = setup({ manifest: '9.9.9', globalVersion: '9.9.9 (sqlite: node-sqlite)', npmExitCode: 1 });
    expect(resolve(layout)).toBe('code-audit');
  });

  it('stale: with a failed pin, a mismatched global is skipped with a warn and falls through to the last-ditch npx', () => {
    const layout = setup({ manifest: '9.9.9', globalVersion: '9.9.8', npmExitCode: 1 });
    const { stdout, stderr } = resolveDetail(layout);
    expect(stdout).toBe('npx -y -p code-auditor-mcp@9.9.9 code-audit');
    // As above: the warn is a diagnostic to the log, never stderr.
    expect(stderr).toBe('');
    const log = hookLog(layout);
    expect(log).toContain('warn');
    expect(log).toContain('9.9.8');
  });

  it('stale project-local: a mismatched CLAUDE_PROJECT_DIR install is skipped with a warn', () => {
    const layout = setup({ manifest: '9.9.9', npmExitCode: 1 });
    const project = mkdtempSync(join(tmpdir(), 'ca-hook-project-'));
    const local = join(project, 'node_modules', '.bin', 'code-audit');
    mkdirSync(join(local, '..'), { recursive: true });
    writeFileSync(local, '');
    chmodSync(local, 0o755);
    layout.programs[local] = reportsVersion('9.9.7');
    const fake = fakeHookDeps({
      env: { XDG_CACHE_HOME: layout.cache, PATH: layout.bin, CLAUDE_PLUGIN_ROOT: join(layout.base, 'plugin'), CLAUDE_PROJECT_DIR: project },
      programs: layout.programs,
    });
    expect(createHook(fake.deps).resolveCodeAudit().join(' ')).toBe('npx -y -p code-auditor-mcp@9.9.9 code-audit');
    expect(hookLog(layout)).toContain(`warn: ${local} is 9.9.7 but this plugin needs 9.9.9`);
  });

  it('install-failure: a failed install falls back to a last-ditch npx command, never empty', () => {
    const layout = setup({ manifest: '9.9.9', npmExitCode: 1 });
    expect(resolve(layout)).toBe('npx -y -p code-auditor-mcp@9.9.9 code-audit');
  });

  it('install-failure: npm missing entirely also falls back to the npx command', () => {
    const layout = setup({ manifest: '9.9.9' });
    delete layout.programs.npm;
    expect(resolve(layout)).toBe('npx -y -p code-auditor-mcp@9.9.9 code-audit');
  });

  it('absence: an unreadable manifest yields a well-formed @latest command, never a range', () => {
    const layout = setup({ manifest: null });
    const out = resolve(layout);
    expect(out).toBe('npx -y -p code-auditor-mcp@latest code-audit');
    expect(out).not.toContain('^');
  });

  it('absence: a manifest flattened to <plugin>/plugin.json is read too', () => {
    const layout = setup({ manifest: null });
    writeFileSync(join(layout.base, 'plugin', 'plugin.json'), JSON.stringify({ version: '9.9.9' }));
    expect(resolve(layout)).toBe(pinnedBin(layout, '9.9.9'));
  });

  it('self-location: resolves to the pinned bin when CLAUDE_PLUGIN_ROOT is unset (no env-var dependency)', () => {
    // hook.mjs "lives" in the layout, with the host variable absent — pluginRoot()
    // must derive the root from its own location, not from an environment we don't
    // control. The absence of the variable must be a complete non-event.
    const layout = setup({ manifest: '9.9.9' });
    expect(resolveSelfLocating(layout)).toBe(pinnedBin(layout, '9.9.9'));
  });

  it('self-location: still resolves from its own location when CLAUDE_PLUGIN_ROOT points at a wrong path', () => {
    // The override is honored only when it is a real plugin (scripts/hook.mjs
    // present); a wrong path is ignored and the root is self-located. A hostile or
    // stale value must not be able to redirect — or disable — the hook.
    const layout = setup({ manifest: '9.9.9' });
    expect(resolveSelfLocating(layout, '/nonexistent/wrong/plugin')).toBe(pinnedBin(layout, '9.9.9'));
  });

  it('the shipped hook self-locates to the repo plugin/ dir', () => {
    const { hook } = { hook: createHook(fakeHookDeps().deps) };
    expect(hook.pluginRoot()).toBe(join(__dirname, '..', '..', 'plugin'));
  });
});
