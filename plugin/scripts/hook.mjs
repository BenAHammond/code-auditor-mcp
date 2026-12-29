#!/usr/bin/env node
/**
 * The code-auditor plugin hooks, in one dependency-free Node module.
 *
 *   node hook.mjs audit        PostToolUse: `code-audit changed` on the edited file
 *   node hook.mjs self-audit   PostToolUse: `code-audit self-audit` (analyzers/ + languages/)
 *   node hook.mjs warm         SessionStart: background-install the pinned CLI
 *   node hook.mjs drift-check  SessionStart: re-hash installed files vs manifest.json
 *   node hook.mjs resolve      print the CLI invocation the hooks would use
 *
 * `hook-audit.sh`, `hook-self-audit.sh`, `hook-warm.sh` and `hook-drift-check.sh`
 * are one-line wrappers that exec this module, so `hooks.json` and existing
 * installs keep working. The plugin ships without `dist/`, so nothing here
 * imports the package's compiled code.
 *
 * Every effect (processes, filesystem, env, clock, stdout/stderr) goes through
 * a `deps` object (see `defaultDeps`), so tests call these functions in their
 * own process with fakes.
 *
 * Two rules enforced here are the fix for "the hook died quietly" (three times:
 * unset CLAUDE_PLUGIN_ROOT, a stale global binary, a removed CLI flag):
 *   1. every CLI candidate — the bundled sibling included — is used only when
 *      its `--version` matches the manifest; a stale one is warned about in the
 *      hook log and skipped, falling through to the pinned install, and
 *      `assertCompatible` re-checks whatever resolves (the loud backstop);
 *   2. a non-zero CLI exit that is NOT a finding (2) is a broken hook: it is
 *      written to the hook log as HOOK BROKEN, never treated as a clean pass.
 *
 * Hook contract (Spec 68 §hook-contract): the PostToolUse hooks exit 2 with the
 * finding on stderr (the channel Claude Code feeds back on exit 2), otherwise
 * exit 0 — a broken tool is written to the hook log, never to stderr, and never
 * fails the edit. The SessionStart hooks never exit non-zero.
 *
 * The plugin root is this file's grand-parent directory (`<plugin>/scripts/
 * hook.mjs`). `CLAUDE_PLUGIN_ROOT` is honored only as a validated override (it
 * must contain `scripts/hook.mjs`), so an unset or wrong value can never decide
 * whether the tool runs.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOOK_LOG_DIR_TAIL, HOOK_LOG_FILE } from './hook-log-path.mjs';

/** The file whose presence validates a `CLAUDE_PLUGIN_ROOT` override. */
export const PLUGIN_SENTINEL = 'scripts/hook.mjs';

/**
 * Source extensions the audit hook hands to the CLI. Mirrors
 * `getSourceExtensions()` (the language-registry union plus the raw and
 * style-markup extensions the pipeline reads directly); `src/plugin-manifest.spec.ts`
 * pins this list to that function. A mismatch is harmless (the CLI already
 * exits 0 on a no-auditable-files scope) — this only skips the CLI spin-up on a
 * prose edit.
 */
export const SOURCE_EXTENSIONS = [
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.go', '.lua',
  '.json', '.css', '.scss', '.sql', '.toml', '.prisma', '.env', '.astro', '.vue', '.svelte', '.html',
];

/**
 * Is this path a file the CLI audits? By extension, except dotenv files, which
 * are named rather than extended (`.env`, `.env.test`, `prod.env`) — the same
 * rule as the CLI's `isEnvFileName` (src/utils/fileDiscovery.ts).
 *
 * @param {string} file
 * @returns {boolean}
 */
export function isAuditedSourceFile(file) {
  const base = file.slice(Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\')) + 1);
  if (base === '.env' || base.startsWith('.env.') || (base.endsWith('.env') && base.length > 4)) return true;
  return SOURCE_EXTENSIONS.some((ext) => file.endsWith(ext));
}

/** The line each hook logs once it has run to completion. */
const HOOK_RAN = '[code-auditor] HOOK RAN';

/**
 * The real effects.
 * @returns {HookDeps}
 *
 * @typedef {object} HookDeps
 * @property {Record<string, string | undefined>} env
 * @property {string} scriptDir - the directory this module lives in
 * @property {() => string} cwd
 * @property {() => Date} now
 * @property {() => string} homedir
 * @property {() => string} readStdin
 * @property {(s: string) => void} writeStdout
 * @property {(s: string) => void} writeStderr
 * @property {typeof fs} fs - existsSync, statSync, accessSync, readFileSync, mkdirSync, appendFileSync
 * @property {(cmd: string, args: string[], opts: object) => { status: number | null, signal?: string | null, stdout?: string, stderr?: string, error?: Error }} spawnSync
 * @property {(cmd: string, args: string[], opts: object) => void} spawnDetached - fire and forget
 */
export function defaultDeps() {
  return {
    env: process.env,
    scriptDir: path.dirname(fileURLToPath(import.meta.url)),
    cwd: () => process.cwd(),
    now: () => new Date(),
    homedir,
    readStdin: () => {
      try {
        return fs.readFileSync(0, 'utf8');
      } catch {
        return '';
      }
    },
    writeStdout: (s) => process.stdout.write(s),
    writeStderr: (s) => process.stderr.write(s),
    fs,
    spawnSync: (cmd, args, opts) => spawnSync(cmd, args, { encoding: 'utf8', ...opts }),
    spawnDetached: (cmd, args, opts) => {
      const child = spawn(cmd, args, { ...opts, detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    },
  };
}

/** The leading X.Y.Z (with optional -prerelease) in a version string, or ''. */
export function semverOf(text) {
  const m = /[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?/.exec(text ?? '');
  return m ? m[0] : '';
}

/** A command (argv) as the hooks log and print it. */
export function commandString(argv) {
  return argv.join(' ');
}

/**
 * Bind the hook logic to a set of effects.
 * @param {Partial<HookDeps>} [overrides] - replaced effects; the rest are real.
 */
export function createHook(overrides = {}) {
  const deps = { ...defaultDeps(), ...overrides };
  const { env } = deps;
  const dfs = deps.fs;

  const isFile = (p) => {
    try {
      return dfs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const isDir = (p) => {
    try {
      return dfs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  const isExecutable = (p) => {
    try {
      dfs.accessSync(p, fs.constants.X_OK);
      return isFile(p);
    } catch {
      return false;
    }
  };

  // --- plugin root + manifest version ---------------------------------------

  /** The plugin's install root: this module's grand-parent, unless a valid override is set. */
  function pluginRoot() {
    const override = env.CLAUDE_PLUGIN_ROOT;
    if (override && isFile(path.join(override, PLUGIN_SENTINEL))) return override;
    return path.dirname(deps.scriptDir);
  }

  // Memoized: the manifest cannot change mid-hook, and three call sites read it.
  let memoVersion;
  /** The version this plugin declares in its manifest, or ''. */
  function pluginVersion() {
    if (memoVersion !== undefined) return memoVersion;
    memoVersion = '';
    const root = pluginRoot();
    // .claude-plugin/plugin.json is the convention; a few installs flatten it.
    for (const f of [`${root}/.claude-plugin/plugin.json`, `${root}/plugin.json`]) {
      try {
        const v = JSON.parse(dfs.readFileSync(f, 'utf8')).version;
        if (v) {
          memoVersion = String(v);
          break;
        }
      } catch {
        /* try the next location */
      }
    }
    return memoVersion;
  }

  // --- hook log ----------------------------------------------------------------

  const cacheHome = () => env.XDG_CACHE_HOME || `${env.HOME ?? deps.homedir()}/.cache`;

  /** The hook log's directory (`${XDG_CACHE_HOME:-$HOME/.cache}/<HOOK_LOG_DIR_TAIL>`). */
  function hookLogDir() {
    return `${cacheHome()}/${HOOK_LOG_DIR_TAIL}`;
  }
  function hookLogFile() {
    return `${hookLogDir()}/${HOOK_LOG_FILE}`;
  }
  /** Append `[YYYY-MM-DDTHH:MM:SSZ] <message>` to the hook log; never throws. */
  function hookLog(message) {
    try {
      dfs.mkdirSync(hookLogDir(), { recursive: true });
    } catch {
      return;
    }
    appendLog(`[${deps.now().toISOString().replace(/\.\d+Z$/, 'Z')}] ${message}\n`);
  }
  function appendLog(text) {
    try {
      dfs.appendFileSync(hookLogFile(), text);
    } catch {
      /* the log is best-effort */
    }
  }

  // --- CLI resolution ------------------------------------------------------------

  /** The deterministic dir the pinned CLI is installed into (version in the path). */
  function pinDir() {
    return `${cacheHome()}/code-auditor/cli/${pluginVersion()}`;
  }
  const pinnedBinPath = () => `${pinDir()}/node_modules/.bin/code-audit`;

  /** `npm install` arguments for the pinned package into `dir`. */
  const npmInstallArgs = (dir, version) => [
    'install', '--prefer-offline', '--prefix', dir, `code-auditor-mcp@${version}`,
    '--no-audit', '--no-fund', '--ignore-scripts', '--silent',
  ];

  /** `<argv> --version` stdout, trailing newlines stripped; '' when it cannot run. */
  function versionOutput(argv) {
    try {
      const r = deps.spawnSync(argv[0], [...argv.slice(1), '--version'], {
        env,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return String(r.stdout ?? '').replace(/\n+$/, '');
    } catch {
      return '';
    }
  }

  /** True when `<argv> --version` reports exactly this plugin's semver. */
  function cliIsCompatible(argv) {
    const pv = semverOf(pluginVersion());
    const cv = semverOf(versionOutput(argv));
    return pv !== '' && cv !== '' && pv === cv;
  }

  /** One log line naming a stale CLI candidate that resolution skipped. */
  function warnStale(argv) {
    const pv = semverOf(pluginVersion());
    const cv = semverOf(versionOutput(argv));
    hookLog(
      `[code-auditor] warn: ${commandString(argv)} is ${cv || 'unidentified'} but this plugin needs ` +
        `${pv || 'its version'} — using the pinned install instead; update the install to restore the fast path`,
    );
  }

  /**
   * Ensure the pinned package is installed in `pinDir()` and return its bin path,
   * or null. Installing (not `npx -p <pkg>@<ver> <bin>`) keeps PATH out of it: a
   * same-named global or volta shim earlier in PATH would shadow npx's bin.
   */
  function resolvePinnedBin() {
    const pv = pluginVersion();
    if (!pv) return null;
    const dir = pinDir();
    const bin = pinnedBinPath();
    if (!isExecutable(bin)) {
      try {
        dfs.mkdirSync(dir, { recursive: true });
      } catch {
        return null;
      }
      // --ignore-scripts is safe here (the CLI uses node:sqlite and ships
      // prebuilt binaries) and avoids any install-script work.
      let r;
      try {
        r = deps.spawnSync('npm', npmInstallArgs(dir, pv), { env, stdio: 'ignore' });
      } catch {
        return null;
      }
      if (!r || r.status !== 0) return null;
    }
    return bin;
  }

  /** The first directory on PATH holding an executable `name`, as `command -v` finds it. */
  function onPath(name) {
    for (const dir of String(env.PATH ?? '').split(':')) {
      if (isExecutable(path.join(dir || '.', name))) return true;
    }
    return false;
  }

  /**
   * The CLI invocation to use, as argv. Every candidate is used only when its
   * `--version` matches the manifest:
   *   1. the bundled sibling `<root>/../dist/cli.js` (npm installs);
   *   2. the pinned install, exact manifest version — tried before the
   *      project-local and PATH candidates so a pin wins over a stale shim;
   *   3. the project-local `node_modules/.bin/code-audit`;
   *   4. `code-audit` on PATH;
   *   5. last ditch: `npx -y -p code-auditor-mcp@<version|latest> code-audit`,
   *      which `assertCompatible` rejects loudly if it cannot be verified.
   * @returns {string[]}
   */
  function resolveCodeAudit() {
    const root = pluginRoot();
    const sibling = `${root}/../dist/cli.js`;
    if (isFile(sibling)) {
      if (cliIsCompatible([sibling])) return [sibling];
      warnStale([sibling]);
    }

    // Pin to the plugin's exact version, never a range: `@^3.0.0` could resolve a
    // cached older CLI and silently drive this plugin with the wrong analyzer code.
    const pv = pluginVersion();
    if (pv) {
      const bin = resolvePinnedBin();
      if (bin) return [bin];
    }

    const project = env.CLAUDE_PROJECT_DIR;
    if (project && isExecutable(`${project}/node_modules/.bin/code-audit`)) {
      const local = [`${project}/node_modules/.bin/code-audit`];
      if (cliIsCompatible(local)) return local;
      warnStale(local);
    }
    if (onPath('code-audit')) {
      if (cliIsCompatible(['code-audit'])) return ['code-audit'];
      warnStale(['code-audit']);
    }

    return ['npx', '-y', '-p', `code-auditor-mcp@${pv || 'latest'}`, 'code-audit'];
  }

  /**
   * The loud backstop: true only when `argv` reports this plugin's exact semver.
   * The pinned install is exempt — its path encodes the version it was installed
   * at, so a `--version` round-trip (~165ms) would re-prove what the path states.
   * A mismatch, or a version that cannot be determined, is logged and refused.
   */
  function assertCompatible(argv) {
    if (argv.length === 1 && argv[0] === pinnedBinPath()) return true;
    const pv = pluginVersion();
    const cv = versionOutput(argv);
    const pvSem = semverOf(pv);
    const cvSem = semverOf(cv);
    if (!pvSem || !cvSem) {
      hookLog(
        `[code-auditor] HOOK BROKEN: cannot verify CLI version (plugin='${pv}' cli='${cv}') — refusing to run an unidentified binary`,
      );
      return false;
    }
    if (pvSem !== cvSem) {
      hookLog(`[code-auditor] version mismatch: plugin ${pvSem} vs CLI ${cvSem} — pin the CLI to the plugin version`);
      return false;
    }
    return true;
  }

  // --- PostToolUse hooks -----------------------------------------------------------

  /** The edited file from the PostToolUse event JSON (`tool_input.file_path` or `.path`), or ''. */
  function editedFile(eventText) {
    try {
      const d = JSON.parse(eventText);
      const f = d?.tool_input?.file_path || d?.tool_input?.path || '';
      return typeof f === 'string' ? f : '';
    } catch {
      return '';
    }
  }

  /** `file` as an absolute path: absolute passes through; relative resolves against cwd. */
  function absoluteFile(file) {
    if (file.startsWith('/')) return file;
    const dir = path.resolve(deps.cwd(), path.dirname(file));
    // An unresolvable directory leaves just `/<basename>` — outside any project.
    return `${isDir(dir) ? dir : ''}/${path.basename(file)}`;
  }

  /** CLAUDE_PROJECT_DIR, absolute. */
  function projectDirAbs() {
    const project = env.CLAUDE_PROJECT_DIR;
    return isDir(project) ? path.resolve(deps.cwd(), project) : project.replace(/\/$/, '');
  }

  /** True when `fileAbs` is inside CLAUDE_PROJECT_DIR (or no project is set). */
  function insideProject(fileAbs) {
    if (!env.CLAUDE_PROJECT_DIR) return true;
    return fileAbs.startsWith(`${projectDirAbs()}/`);
  }

  /**
   * The project an edit is judged in. CLAUDE_PROJECT_DIR when it is a project (it
   * holds a `.codeauditor.json` or a `.git`): a repository session is judged as a
   * whole, its submodules and nested clones under its root config as before.
   * When it is a plain folder of several repositories, the nearest directory from
   * the file up holding either marker, else the folder: a daemon over a whole such
   * folder once ran for days. `package.json` is no boundary.
   * @param {string} fileAbs - The edited file, absolute, inside CLAUDE_PROJECT_DIR.
   * @returns {string} The project root to pass as `-p`.
   */
  function projectOf(fileAbs) {
    const top = projectDirAbs();
    const isProject = (dir) => dfs.existsSync(path.join(dir, '.codeauditor.json')) || dfs.existsSync(path.join(dir, '.git'));
    if (isProject(top)) return top;
    for (let dir = path.dirname(fileAbs); dir.startsWith(`${top}/`); dir = path.dirname(dir)) {
      if (isProject(dir)) return dir;
    }
    return top;
  }

  /**
   * Run `<cli> <subcommand> --stdin --json [-p project]` on `input`, CLI stderr to
   * the hook log, and turn its exit code into the hook's. The project is the
   * edited file's ({@link projectOf}) when CLAUDE_PROJECT_DIR is set.
   */
  function runCli(argv, subcommand, input, label, fileAbs) {
    try {
      dfs.mkdirSync(hookLogDir(), { recursive: true });
    } catch {
      /* best-effort */
    }
    const args = [...argv.slice(1), subcommand, '--stdin', '--json'];
    if (env.CLAUDE_PROJECT_DIR) args.push('-p', projectOf(fileAbs));
    let r;
    try {
      r = deps.spawnSync(argv[0], args, {
        env: { ...env, CODE_AUDITOR_HOOK: '1' },
        input: `${input}\n`,
        stdio: ['pipe', 'pipe', 'pipe'],
        // A finding is unbounded JSON; the shell hook had no output cap either.
        maxBuffer: 256 * 1024 * 1024,
      });
    } catch (e) {
      r = { status: null, error: e };
    }
    if (r.stderr) appendLog(String(r.stderr));
    // A process that could not start, or died on a signal, is a broken tool.
    const exitCode = typeof r.status === 'number' ? r.status : 127;
    const finding = String(r.stdout ?? '').replace(/\n+$/, '');

    // A completed run — clean (0) or finding (2) — is the positive "the hook is
    // alive" record that lets src/hookLog.ts clear a prior HOOK NOT RUNNING.
    if (exitCode === 0 || exitCode === 2) hookLog(HOOK_RAN);

    // Exit 2 = a finding. A PostToolUse hook's feedback channel on exit 2 is
    // stderr (stdout is discarded), so re-emit it there, and record it in the log.
    if (exitCode === 2) {
      hookLog(`[code-auditor] FINDING: ${finding}`);
      deps.writeStderr(`${finding}\n`);
      return 2;
    }
    if (exitCode !== 0) {
      hookLog(
        `[code-auditor] HOOK BROKEN: ${label} exited ${exitCode} (neither clean nor a finding). ` +
          'Fix the install — do not treat this as a clean pass.',
      );
    }
    return 0;
  }

  /**
   * PostToolUse: run the diff-scoped gate (`changed`) on the edited file.
   * CODE_AUDITOR_HOOK=1 tells the CLI to enqueue and read a cached result, never
   * to run an in-process audit.
   * @returns {0 | 2}
   */
  function audit(eventText) {
    const file = editedFile(eventText);
    if (!file) return 0;
    // Out-of-repo edit no-op (Spec 35 item 9).
    if (env.CLAUDE_PROJECT_DIR && !insideProject(absoluteFile(file))) return 0;
    // Source-file extension scope (Spec 35 item 10).
    if (!isAuditedSourceFile(file)) return 0;
    const cli = resolveCodeAudit();
    if (!assertCompatible(cli)) return 0;
    return runCli(cli, 'changed', file, 'code-audit', absoluteFile(file));
  }

  /** True when `fileAbs` is production source in the self-audit scope. */
  function inSelfAuditScope(fileAbs) {
    if (!fileAbs.includes('/src/analyzers/') && !fileAbs.includes('/src/languages/')) return false;
    return !['__tests__', '.test.', '.spec.', 'fixtures', 'ruleRegistry.ts'].some((s) => fileAbs.includes(s));
  }

  /**
   * PostToolUse: enforce the self-audit scope (analyzers/ + languages/) at edit
   * time (Spec 33 Item 15). A no-op for every edit outside that scope.
   * @returns {0 | 2}
   */
  function selfAudit(eventText) {
    const file = editedFile(eventText);
    if (!file) return 0;
    const fileAbs = absoluteFile(file);
    if (env.CLAUDE_PROJECT_DIR && !insideProject(fileAbs)) return 0;
    if (!inSelfAuditScope(fileAbs)) return 0;
    const cli = resolveCodeAudit();
    if (!assertCompatible(cli)) return 0;
    return runCli(cli, 'self-audit', fileAbs, 'self-audit', fileAbs);
  }

  // --- SessionStart hooks -------------------------------------------------------------

  /**
   * SessionStart: start the pinned install in the background so the first edit
   * after a marketplace install is not a cold download. Never blocks, never
   * complains, always 0. An installed bin skips npm entirely; an unreadable
   * manifest warms nothing (warming @latest could pin the wrong version).
   * @returns {0}
   */
  function warm() {
    const pv = pluginVersion();
    if (pv && !isExecutable(pinnedBinPath())) {
      try {
        deps.spawnDetached('npm', npmInstallArgs(pinDir(), pv), { env });
      } catch {
        /* a warm-the-cache nicety must never fail the session */
      }
    }
    hookLog(HOOK_RAN);
    return 0;
  }

  /**
   * SessionStart: re-hash every installed plugin file against the shipped
   * `manifest.json` and warn on stderr about drift (board row 7). Never fails
   * the session, always 0.
   * @returns {0}
   */
  function driftCheck() {
    const root = pluginRoot();
    const manifestPath = [`${root}/.claude-plugin/manifest.json`, `${root}/manifest.json`].find(isFile);
    let manifest = null;
    if (manifestPath) {
      try {
        manifest = JSON.parse(dfs.readFileSync(manifestPath, 'utf8'));
      } catch {
        manifest = null; // unreadable manifest — nothing to compare, stay quiet
      }
    }
    if (manifest) {
      const problems = [];
      for (const [rel, expected] of Object.entries(manifest.files || {})) {
        let actual;
        try {
          actual = createHash('sha256').update(dfs.readFileSync(path.join(root, rel))).digest('hex');
        } catch {
          problems.push(`${rel} (missing)`);
          continue;
        }
        if (actual !== expected) problems.push(rel);
      }
      if (problems.length > 0) {
        deps.writeStderr(
          `[code-auditor] installed plugin differs from shipped ${manifest.version || '?'} ` +
            `in ${problems.length} file(s); reinstall the plugin to restore the source tree as ` +
            `the single source of truth:\n` +
            problems.map((p) => `  - ${p}\n`).join(''),
        );
      }
    }
    hookLog(HOOK_RAN);
    return 0;
  }

  /**
   * Dispatch a hook by name.
   * @param {string[]} argv - `[hookName, ...]`
   * @returns {number} the exit code
   */
  function main(argv) {
    const name = argv[0];
    try {
      switch (name) {
        case 'audit':
          return audit(deps.readStdin());
        case 'self-audit':
          return selfAudit(deps.readStdin());
        case 'warm':
          return warm();
        case 'drift-check':
          return driftCheck();
        case 'resolve':
          deps.writeStdout(`${commandString(resolveCodeAudit())}\n`);
          return 0;
        default:
          deps.writeStderr(`[code-auditor] hook.mjs: unknown hook "${name ?? ''}" (audit | self-audit | warm | drift-check | resolve)\n`);
          return 1;
      }
    } catch (e) {
      // An internal fault is a broken hook: log it, never fail the edit or session.
      hookLog(`[code-auditor] HOOK BROKEN: ${name} hook failed internally: ${e?.stack ?? e}`);
      return 0;
    }
  }

  return {
    deps,
    pluginRoot,
    pluginVersion,
    hookLogDir,
    hookLogFile,
    hookLog,
    pinDir,
    resolvePinnedBin,
    resolveCodeAudit,
    cliIsCompatible,
    warnStale,
    assertCompatible,
    editedFile,
    audit,
    selfAudit,
    warm,
    driftCheck,
    main,
  };
}

/** True when this module is the process entry point (symlinked installs included). */
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = createHook().main(process.argv.slice(2));
}
