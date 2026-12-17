/**
 * The environment every process verify-daemon-smoke spawns runs in: the
 * daemon, each `code-audit` command, and the hook runs.
 *
 * Telemetry is forced off. The smoke dismisses a real finding, and a
 * developer who opted in with `code-audit telemetry enable` would otherwise
 * send that test dismissal to the production feedback service. The
 * environment variable outranks the persisted opt-in, so nothing a gate run
 * does reaches the endpoint, whatever the machine's config says.
 *
 * @param {NodeJS.ProcessEnv} base - The parent's environment.
 * @param {string} cacheRoot - The throwaway cache root for this run.
 * @returns {NodeJS.ProcessEnv} The child environment.
 */
export function smokeEnv(base, cacheRoot) {
  const env = {
    ...base,
    // The single knob getFallbackCacheRoot honours — moves the daemon socket, the
    // index DB, the detached log, and the Go-analyzer cache into the throwaway
    // cache dir so this run cannot collide with (or litter) the user's cache.
    XDG_CACHE_HOME: cacheRoot,
    // chalk disables colour on a non-TTY anyway; belt-and-suspenders for the
    // summary-header substring assertions.
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    // Spec 51 / release directive 5 — the daemon (and every command) must run on
    // Node's built-in node:sqlite, never on better-sqlite3. Forcing the backend
    // proves no runtime path silently requires the optional native module: if
    // any path hard-depended on better-sqlite3 it would fail here rather than
    // quietly fall back. `--version` reports the forced backend.
    CODE_AUDITOR_SQLITE_BACKEND: 'node-sqlite',
    // Gate runs never send feedback, whatever the persisted opt-in says.
    CODE_AUDITOR_TELEMETRY: '0',
  };
  delete env.CODE_AUDITOR_DATA_DIR;
  return env;
}
