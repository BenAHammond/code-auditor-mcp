/**
 * Configuration Loader (Functional)
 * Handles loading and merging configuration from multiple sources
 */

import { promises as fs, realpathSync } from 'fs';
import path from 'path';
import { AuditConfig, PathProfile, ProjectFileConfig, PROJECT_FILE_CONFIG_KEYS } from '../types.js';
import { getDefaultConfig, DEFAULT_CODE_INDEX_CONFIG, mergePathProfiles } from './defaults.js';
import { RUNTIME_DEFAULT_CONFIGS, OPT_IN_CONFIG_SHAPES } from './effectiveConfig.js';
import { DISMISS_COMMAND } from '../core/remedies.js';

/**
 * A config key dropped by `sanitizeProjectFileConfig`, with why.
 * Surfaced in CLI output — a silent drop is how this class of bug survives.
 *
 * Only *value-level* rejections remain here: a path that escapes the project
 * root, or a file-sourced output directory (refused for security). Unknown keys
 * no longer land in this array — they throw (see `sanitizeProjectFileConfig`).
 */
export interface RejectedConfigEntry {
  key: string;
  value: string;
  reason: 'outside-project-root' | 'output-directory-refused';
}

/**
 * What `loadConfig` returns: the merged config plus every file-sourced entry
 * that was rejected during sanitization (Spec 61 R1.4).
 */
export interface LoadConfigResult {
  config: AuditConfig;
  rejected: RejectedConfigEntry[];
}

/** Realpath that falls back to `path.resolve` when the path does not exist
 * (globs, not-yet-created output dirs). */
function realpathIfExists(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
}

/**
 * Realpath the deepest *existing ancestor* of `p`, rejoining the non-existent
 * (glob) suffix. A containment check must compare the candidate against the
 * realpath'd project root on the same canonical basis: `path.resolve` alone
 * leaves `/var` (symlinked to `/private/var` on macOS) unresolved, so a glob
 * like `src/**` would otherwise be misread as outside the root. Realpathing the
 * existing prefix still resolves any symlink in the path, so a symlink pointing
 * out of the tree is caught.
 */
function realpathExistingAncestor(p: string): string {
  let cur = p;
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(cur);
      return suffix.length === 0 ? real : path.join(real, ...suffix.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(p); // nothing above exists
      suffix.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** True when `candidate` is `projectRootReal` or beneath it. Comparison is on
 * resolved real paths, so a symlink pointing out of the tree is caught. */
function isWithinProjectRoot(candidate: string, projectRootReal: string): boolean {
  return candidate === projectRootReal || candidate.startsWith(projectRootReal + path.sep);
}

/**
 * Top-level config keys that were renamed; the live key each one moved to. Used
 * by `sanitizeProjectFileConfig` to turn an unknown key into a migration message
 * (`analyzerConfig` → `analyzerConfigs`) instead of a bare "not recognised".
 */
const RENAMED_TOP_LEVEL_KEYS: Record<string, string> = {
  analyzerConfig: 'analyzerConfigs',
};

/**
 * Spec 61 R1.2 — strip every key not in `PROJECT_FILE_CONFIG_KEYS` and contain
 * path-valued keys to the project root. `raw` is the untrusted `JSON.parse`
 * result of a `.codeauditor.json` found inside the project being audited.
 *
 * `scope` is the canonical example of what this rejects: it was never declared
 * on `AuditConfig`, reached `execSync(\`git diff --name-only ${ref}\`)` only
 * because `mergeConfig` iterated raw JSON keys, and is absent from
 * `PROJECT_FILE_CONFIG_KEYS`.
 *
 * An unknown key is NOT silently dropped — it throws, naming the key and (where
 * one exists) the live key it was renamed to. This is the *single* disposition
 * for unknown keys in the loader: the same path `validateThresholds` uses, not
 * a soft-reject into a `rejected` array.
 *
 * @param raw The untrusted `JSON.parse` result of a `.codeauditor.json` file.
 * @param configPath The path to the config file, used to resolve relative paths.
 * @param projectRoot The project root that path-valued keys must stay within.
 * @returns The sanitized config fragment plus every value-level rejection.
 */
export function sanitizeProjectFileConfig(
  raw: unknown,
  configPath: string,
  projectRoot: string,
): { config: Partial<ProjectFileConfig>; rejected: RejectedConfigEntry[] } {
  const rejected: RejectedConfigEntry[] = [];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${configPath} must hold a JSON object of settings, such as {"rules": [...]}.`);
  }
  // An empty object declares no rules, as `[]` does; any other non-array is a rule list mis-shaped,
  // whose rules would never run.
  const { rules } = raw as { rules?: unknown };
  const noRules = rules !== null && typeof rules === 'object' && !Array.isArray(rules) && Object.keys(rules).length === 0;
  if (rules !== undefined && !Array.isArray(rules) && !noRules) {
    throw new Error(`"rules" in ${configPath} must be an array of rule objects ([{"id": …, "kind": …}]), not ${rules === null ? 'null' : typeof rules}.`);
  }

  const entries = Object.entries(raw as Record<string, unknown>);
  const unknownKeys = entries
    .filter(([key]) => !(PROJECT_FILE_CONFIG_KEYS as readonly string[]).includes(key))
    .map(([key]) => key);
  if (unknownKeys.length > 0) {
    const lines = unknownKeys.map((key) => {
      const live = RENAMED_TOP_LEVEL_KEYS[key];
      return live
        ? `"${key}" is not recognised — the live key is "${live}"`
        : `"${key}" is not recognised and has no live equivalent — remove it`;
    });
    throw new Error(`Unknown configuration keys in ${configPath}:\n${lines.map((l) => `  - ${l}`).join('\n')}`);
  }

  const configDir = path.dirname(configPath);
  const projectRootReal = realpathIfExists(projectRoot);
  const config: Partial<ProjectFileConfig> = {};

  for (const [key, value] of entries) {
    if (value === undefined) continue;

    if (key === 'includePaths' || key === 'excludePaths') {
      if (!Array.isArray(value)) continue;
      const kept: string[] = [];
      for (const entry of value) {
        if (typeof entry !== 'string') continue;
        const resolved = path.resolve(configDir, entry);
        if (!isWithinProjectRoot(realpathExistingAncestor(resolved), projectRootReal)) {
          rejected.push({ key, value: entry, reason: 'outside-project-root' });
          continue;
        }
        kept.push(resolved);
      }
      config[key] = kept;
      continue;
    }

    if (key === 'outputDir' || key === 'outputDirectory') {
      if (typeof value !== 'string') continue;
      // Spec 61 R1.2 follow-up — a file-config-supplied output path is refused,
      // not clamped. The report writer writes only to an explicit CLI `--output`
      // path (or stdout); accepting an in-tree config path would pin a
      // destructive report write inside the audited project. Refuse the key so
      // it can never silently redirect a report into the tree.
      rejected.push({ key, value, reason: 'output-directory-refused' });
      continue;
    }

    (config as Record<string, unknown>)[key] = value;
  }

  return { config, rejected };
}

/**
 * Load configuration from multiple sources
 *
 * @param options Loader options: the config path, project root, and CLI overrides.
 * @returns The merged config plus every file-sourced entry that was rejected.
 */
export async function loadConfig(options: {
  configPath?: string;
  projectRoot: string;
  cliArgs?: Partial<AuditConfig>;
}): Promise<LoadConfigResult> {
  // Start with defaults
  let config = getDefaultConfig();

  // Add code index defaults
  (config as any).codeIndex = DEFAULT_CODE_INDEX_CONFIG;

  // Rejected file-sourced keys, surfaced to the CLI (Spec 61 R1.4).
  let rejected: RejectedConfigEntry[] = [];

  // Load from config file if specified
  if (options.configPath) {
    const loaded = await loadFromFile(config, options.configPath, options.projectRoot);
    config = loaded.config;
    rejected = loaded.rejected;
  }

  // Apply CLI arguments (highest priority)
  if (options.cliArgs) {
    config = { ...config, ...options.cliArgs };
  }

  // Normalize paths — resolve relative paths against the config file's directory,
  // or against the project root when there is no config file. Never the process
  // cwd: a daemon or MCP server runs from its install dir, and defaults resolved
  // there match nothing in the project being audited.
  const baseDir = options.configPath ? path.dirname(options.configPath) : options.projectRoot;
  config = normalizePaths(config, baseDir);

  // Merge built-in path profiles with user-configured profiles (Spec-20)
  config.pathProfiles = mergePathProfiles(
    config.pathProfiles,
    (config as any).builtin
  );

  // Spec 61 R1.5 — validateConfig was exported and never called in the run
  // path; a bad config failed the audit only if a downstream reader noticed.
  // Fail loudly here instead of silently skipping a misconfigured rule.
  const errors = validateConfig(config);
  if (errors.length > 0) {
    throw new Error(`Invalid configuration:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  }

  return { config, rejected };
}

/**
 * The one way to resolve a project's effective config. Finds the nearest
 * `.codeauditor.json` walking up from `projectRoot` and loads it over the
 * built-in defaults — or, when there is no config file, loads the defaults
 * alone (normalized against `projectRoot`). Every entry point (audit runner,
 * daemon, `changed` hook, index sync, `print-config`) resolves config through
 * here, so what `print-config` reports is what the audit applies, with or
 * without a config file.
 *
 * @param projectRoot The project root to search upward from and normalize against.
 * @param cliArgs Optional highest-priority overrides.
 * @returns The merged config, the rejected file entries, and the config path found (or null).
 */
export async function resolveProjectConfig(
  projectRoot: string,
  cliArgs?: Partial<AuditConfig>,
): Promise<LoadConfigResult & { configPath: string | null }> {
  const configPath = await findConfigFileUp(projectRoot);
  const loaded = await loadConfig({ configPath: configPath ?? undefined, projectRoot, cliArgs });
  return { ...loaded, configPath };
}

/**
 * Find the nearest `.codeauditor.json` by walking up from `startDir` to the
 * filesystem root. Returns the absolute config path, or null when none exists.
 *
 * This is what lets a scoped audit (`code-audit audit --path src`) still load
 * the project-root config instead of silently falling back to defaults: the
 * config lives at the project root, which is an ancestor of the audit path.
 *
 * @param startDir The directory to begin the upward search from.
 * @returns The absolute path to the nearest `.codeauditor.json`, or null.
 */
export async function findConfigFileUp(startDir: string): Promise<string | null> {
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, '.codeauditor.json');
    try {
      await fs.access(candidate);
      return candidate;
    } catch {
      // not here — continue up
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null; // reached filesystem root
    dir = parent;
  }
}

/**
 * Read the effective health-score floor for a project. When a `.codeauditor.json`
 * exists, this is `loadConfig`'s `thresholds.minHealthScore` — the file's value
 * when it sets one, otherwise `DEFAULT_HEALTH_SCORE_THRESHOLD` (the loader merges
 * the config default). When there is no config file it returns `undefined`, so
 * the caller falls back through `resolveHealthThreshold` — the one place the
 * final fallback is computed. Loading the full config here (not just the raw
 * `thresholds` fragment) means an invalid config surfaces as a load error before
 * any threshold is used, identical to the audit runner. The per-call `threshold`
 * argument still wins over this value.
 *
 * @param projectRoot the project root to search upward from for the config file
 * @returns the configured floor, or `undefined` when no config file exists
 */
export async function loadMinHealthScore(projectRoot: string): Promise<number | undefined> {
  const configPath = await findConfigFileUp(projectRoot);
  if (!configPath) return undefined;
  const { config } = await loadConfig({ configPath, projectRoot });
  return config.thresholds?.minHealthScore;
}

/**
 * Load configuration from a JSON file
 */
async function loadFromFile(
  baseConfig: AuditConfig,
  configPath: string,
  projectRoot: string,
): Promise<{ config: AuditConfig; rejected: RejectedConfigEntry[] }> {
  // Only a missing file is tolerated. Malformed JSON fails the run like an
  // unknown key does: read as no config, it silently switched off every
  // invariant and setting the project declared.
  let content: string;
  try {
    content = await fs.readFile(configPath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { config: baseConfig, rejected: [] };
    throw error;
  }
  let fileConfig: unknown;
  try {
    fileConfig = JSON.parse(content);
  } catch (error) {
    throw new Error(`${configPath} is not valid JSON (${(error as Error).message}). Fix it: until it parses, none of its rules or settings apply.`);
  }
  const { config: sanitized, rejected } = sanitizeProjectFileConfig(fileConfig, configPath, projectRoot);
  return { config: mergeConfig(baseConfig, sanitized), rejected };
}

/**
 * Deep merge two configuration objects
 */
function mergeConfig(base: AuditConfig, override: Partial<ProjectFileConfig>): AuditConfig {
  const result: any = { ...base };

  for (const key in override) {
    const value = override[key as keyof ProjectFileConfig];
    if (value !== undefined) {
      if (typeof value === 'object' && !Array.isArray(value)) {
        const baseValue = base[key as keyof AuditConfig];
        result[key] = {
          ...(typeof baseValue === 'object' ? baseValue : {}),
          ...value
        };
      } else {
        result[key] = value;
      }
    }
  }

  return result;
}

/**
 * Normalize file paths in configuration
 */
function normalizePaths(config: AuditConfig, baseDir?: string): AuditConfig {
  const normalized = { ...config };
  const root = baseDir || process.cwd();

  // Normalize output directory
  if (normalized.outputDirectory) {
    normalized.outputDirectory = path.resolve(root, normalized.outputDirectory);
  }

  // Normalize include/exclude paths
  if (normalized.includePaths) {
    normalized.includePaths = normalized.includePaths.map(p =>
      path.isAbsolute(p) ? p : path.resolve(root, p)
    );
  }

  if (normalized.excludePaths) {
    normalized.excludePaths = normalized.excludePaths.map(p =>
      path.isAbsolute(p) ? p : path.resolve(root, p)
    );
  }

  return normalized;
}

/**
 * Validate configuration
 *
 * @param config The merged config to validate.
 * @returns A list of validation error messages (empty when valid).
 */
export function validateConfig(config: AuditConfig): string[] {
  const errors: string[] = [];

  // Validate severity
  if (config.minSeverity && !['critical', 'severe', 'high'].includes(config.minSeverity)) {
    errors.push(`Invalid severity: ${config.minSeverity}`);
  }

  // Validate path profiles (Spec-20)
  errors.push(...validatePathProfiles(config.pathProfiles));

  // Validate detection mode (Spec-21 R3: shared provenance/fallback mode key)
  errors.push(...validateDetectionConfig(config.analyzerOptions));

  // Validate daemon config (Spec 50 R5)
  errors.push(...validateDaemonConfig(config.daemon));

  // Validate the health-score floor (Spec 11 sweep follow-up)
  errors.push(...validateThresholds(config.thresholds));

  // Validate the analyzer config in full — a phantom namespace (e.g. `component`)
  // or a phantom sub-key (e.g. `data-access.databasePatterns`) configures nothing
  // and must not be silently dropped.
  errors.push(...validateAnalyzerConfigs(config.analyzerConfigs));

  // Validate the value shape of the DRY exclude globs.
  errors.push(...validateDryExcludePatterns(config.analyzerConfigs));

  return errors;
}

/**
 * Validate the entries of `analyzerConfigs.dry.excludePatterns`: glob strings
 * (picomatch, matched relative to the project root — the same matcher as
 * `excludePaths`). A non-string or empty entry would otherwise reach the matcher
 * and fail the run, or match nothing, without saying why. A value that is not a
 * list at all is the kind check's (validateAnalyzerSubKeys), reported once.
 */
function validateDryExcludePatterns(analyzerConfigs: AuditConfig['analyzerConfigs']): string[] {
  const dry = (analyzerConfigs as Record<string, unknown> | undefined)?.['dry'];
  if (dry === null || typeof dry !== 'object' || Array.isArray(dry)) return [];
  const patterns = (dry as Record<string, unknown>).excludePatterns;
  if (!Array.isArray(patterns)) return [];
  if (patterns.some((p) => typeof p !== 'string' || p.length === 0)) {
    return ['analyzerConfigs.dry.excludePatterns must be an array of non-empty glob strings'];
  }
  return [];
}

/**
 * Validate Spec 50 R5 daemon config. `idleTimeoutMs` must be a positive number;
 * `autoStart` must be a boolean — and, since it is declared-but-not-wired, must
 * not be `true` (a user setting it gets told, instead of getting silence).
 */
function validateDaemonConfig(daemon: AuditConfig['daemon']): string[] {
  const errors: string[] = [];
  if (daemon === undefined || daemon === null) return errors;
  if (typeof daemon !== 'object' || Array.isArray(daemon)) {
    errors.push('daemon must be an object');
    return errors;
  }
  if (daemon.autoStart !== undefined && typeof daemon.autoStart !== 'boolean') {
    errors.push('daemon.autoStart must be a boolean');
  }
  if (daemon.autoStart === true) {
    errors.push('daemon.autoStart is not implemented — a daemon is started by `code-audit daemon start`, or by a hook\'s `changed` when none is running; remove the flag or set it to false');
  }
  if (
    daemon.idleTimeoutMs !== undefined &&
    (typeof daemon.idleTimeoutMs !== 'number' || !Number.isFinite(daemon.idleTimeoutMs) || daemon.idleTimeoutMs <= 0)
  ) {
    errors.push('daemon.idleTimeoutMs must be a positive number of milliseconds');
  }
  if (
    daemon.seedTimeoutMs !== undefined &&
    (typeof daemon.seedTimeoutMs !== 'number' || !Number.isFinite(daemon.seedTimeoutMs) || daemon.seedTimeoutMs <= 0)
  ) {
    errors.push('daemon.seedTimeoutMs must be a positive number of milliseconds');
  }
  return errors;
}

/**
 * Validate the restored `thresholds.minHealthScore` (Spec 11 sweep follow-up).
 * Only `minHealthScore` survives the sweep; every other historical `thresholds`
 * key is rejected with a message that *is* the migration — it names the key,
 * says it was removed, and names the live key that replaced it where one exists.
 * A user upgrading from a config that still carries the old keys reads the error
 * and knows exactly what to change (no silent drop, no warning-and-continue).
 *
 * Removed-key fate:
 *   - `maxSevere`/`maxCritical`/`maxHigh`/`maxWarnings` — the severity gate is
 *     gone (Spec 54 R3: every finding blocks), so these have no replacement and
 *     must be deleted.
 *   - `maxComplexity` — moved, not removed: the per-method cyclomatic-complexity
 *     ceiling now lives at `analyzerConfigs.solid.maxMethodComplexity`.
 *   - `maxDuplication` — no live duplication-count threshold; delete it.
 */
function validateThresholds(thresholds: AuditConfig['thresholds']): string[] {
  const errors: string[] = [];
  if (thresholds === undefined || thresholds === null) return errors;
  if (typeof thresholds !== 'object' || Array.isArray(thresholds)) {
    errors.push('thresholds must be an object');
    return errors;
  }

  // Removed `thresholds` key → its live replacement (as a `solid.*` leaf name),
  // or null when the key was removed outright with no replacement.
  const REMOVED: Record<string, string | null> = {
    maxSevere: null,
    maxCritical: null,
    maxHigh: null,
    maxWarnings: null,
    maxComplexity: 'maxMethodComplexity',
    maxDuplication: null,
  };

  const VALID_KEYS = new Set(['minHealthScore']);
  for (const key of Object.keys(thresholds as Record<string, unknown>)) {
    if (VALID_KEYS.has(key)) continue;
    const replacement = REMOVED[key];
    if (replacement !== undefined) {
      if (replacement === null) {
        errors.push(
          `thresholds.${key} was removed and has no replacement — the severity-gate thresholds were removed (Spec 54 R3: every finding blocks); delete it from your config`,
        );
      } else {
        errors.push(
          `thresholds.${key} was removed and replaced by "analyzerConfigs.solid.${replacement}" — move it there`,
        );
      }
    } else {
      errors.push(`Unknown key in thresholds "${key}" — only "minHealthScore" remains`);
    }
  }
  const m = (thresholds as { minHealthScore?: unknown }).minHealthScore;
  if (m !== undefined && (typeof m !== 'number' || !Number.isFinite(m) || m < 0 || m > 100)) {
    errors.push(`thresholds.minHealthScore must be a number 0-100 — got "${String(m)}"`);
  }
  return errors;
}

/**
 * Namespaces that were renamed; the live namespace each one moved to. Used by
 * `validateAnalyzerConfigs` to turn an unknown namespace into a migration
 * message (`component` → `react`) instead of a bare "not recognised".
 */
const RENAMED_NAMESPACES: Record<string, string> = {
  component: 'react',
};

/**
 * Namespaces that were removed outright, with the guidance the rejection
 * carries. `secrets` held one switch, `checkHardcodedSecrets`, which the live
 * rule never read. There is no per-rule off switch (Spec 54 R3); a false
 * finding is dismissed by fingerprint or its file excluded.
 */
const REMOVED_NAMESPACES: Record<string, string> = {
  secrets: `was removed — hardcoded-secret now judges the value itself (a documented credential format, or a credential-named value that is not a placeholder), so it has no options; delete this block. To silence one false finding run ${DISMISS_COMMAND}, or list the file in excludePaths`,
};

/**
 * Analyzer sub-keys that were renamed; the live key each one moved to, keyed by
 * its full dotted path (namespace-qualified, e.g. `solid.classMethodThreshold`).
 * A key absent from this map has no live equivalent and is rejected outright.
 *
 * This is the only hand-maintained fragment — and it is a *migration* map, not a
 * shape definition. The set of *valid* keys is derived from the config types
 * themselves (`RUNTIME_DEFAULT_CONFIGS`), so a new live key needs no entry here;
 * only a key that *moved* does.
 */
const RENAMED_ANALYZER_KEYS: Record<string, string> = {
  'solid.classMethodThreshold': 'solid.maxMethodsPerClass',
  'solid.classMethodsThreshold': 'solid.maxMethodsPerClass',
  'solid.interfaceMemberThreshold': 'solid.maxInterfaceMembers',
  'data-access.performanceThresholds.maxJoins': 'data-access.performanceThresholds.joinedTableCount',
};

/** Why a removed DRY selection key has no effect. */
const DRY_RULES_ALWAYS_RUN =
  `has no effect and was removed — every DRY rule always runs (config tunes thresholds, it does not select rules); delete this key. To silence one false finding run ${DISMISS_COMMAND}, or list the file in excludePaths`;

/** Why a removed DRY normalization key has no effect. */
const DRY_NORMALIZATION_FIXED =
  'has no effect and was removed — duplicate detection always ignores whitespace and comments';

/**
 * Analyzer keys that were removed in favour of a top-level key, with the
 * guidance the rejection carries. `skipTestFiles` switched a compiled-in
 * test-path list on or off per analyzer; test files are now decided by the
 * top-level `excludePaths` alone.
 */
const REMOVED_ANALYZER_KEYS: Record<string, string> = {
  checkImports: DRY_RULES_ALWAYS_RUN,
  checkStrings: DRY_RULES_ALWAYS_RUN,
  checkExpressionSimilarity: DRY_RULES_ALWAYS_RUN,
  ignoreComments: DRY_NORMALIZATION_FIXED,
  ignoreWhitespace: DRY_NORMALIZATION_FIXED,
  skipTestFiles:
    'was removed — test files are decided by the top-level "excludePaths" alone (its defaults list the test runners\' discovery globs; set it to include or exclude tests)',
};

/**
 * Render a key path for an error message, bracket-quoting segments that are not
 * plain identifiers: `analyzerConfigs`, `data-access`, `ormPatterns` →
 * `analyzerConfigs["data-access"].ormPatterns`.
 */
function renderConfigKeyPath(segments: readonly string[]): string {
  // Dot-join identifier segments, but a bracket segment (`["data-access"]`) is
  // appended directly — `analyzerConfigs["data-access"].ormPatterns`, not
  // `analyzerConfigs.["data-access"].ormPatterns`.
  let out = '';
  for (const s of segments) {
    if (/^[A-Za-z0-9_]+$/.test(s)) {
      out += (out === '' ? '' : '.') + s;
    } else {
      out += `["${s}"]`;
    }
  }
  return out;
}

/**
 * Validate a single analyzer-config *namespace* name against the live shape
 * (`RUNTIME_DEFAULT_CONFIGS`). This is the one namespace-recognition check, read
 * by both the `analyzerConfigs` shape validator and the MCP `config` tools:
 * `config.get`/`config.set`/`config.reset` reject a phantom `analyzerName`
 * (`security`, `component`, …) with exactly this wording rather than persisting
 * a row nothing will ever read.
 *
 * @param ns the analyzer-config namespace name.
 * @returns an empty array when live, otherwise the rejection message.
 */
export function validateAnalyzerNamespace(ns: string): string[] {
  if (RUNTIME_DEFAULT_CONFIGS[ns] !== undefined) return [];
  const removed = REMOVED_NAMESPACES[ns];
  if (removed !== undefined) return [`analyzerConfigs.${ns} ${removed}`];
  const live = RENAMED_NAMESPACES[ns];
  return [
    live
      ? `analyzerConfigs.${ns} is not recognised — the live namespace is "${live}"`
      : `analyzerConfigs.${ns} is not recognised and has no live namespace — remove it`,
  ];
}

/**
 * Validate one analyzer namespace's config, as `config set` receives it: the
 * namespace must exist and every key must be one the analyzer has.
 *
 * @param ns - The analyzer namespace (`solid`, `dry`, …).
 * @param config - The config object to store under it.
 * @returns One message per unknown namespace or key; empty when valid.
 */
export function validateAnalyzerConfig(ns: string, config: unknown): string[] {
  return validateAnalyzerConfigs({ [ns]: config } as AuditConfig['analyzerConfigs']);
}

/**
 * Refuse a call's inline `analyzerConfigs` the way a project file's are
 * refused: an unknown namespace or key would otherwise change nothing and say
 * nothing.
 *
 * @param configs - The call's `analyzerConfigs`; absent is valid.
 * @throws One message per unknown namespace or key, joined.
 */
export function assertCallAnalyzerConfigs(configs: unknown): void {
  if (configs === undefined || configs === null) return;
  const errors = typeof configs === 'object' && !Array.isArray(configs)
    ? validateAnalyzerConfigs(configs as AuditConfig['analyzerConfigs'])
    : [`analyzerConfigs must be an object keyed by analyzer name, got ${JSON.stringify(configs)}`];
  if (errors.length > 0) throw new Error(errors.join('; '));
}

/**
 * Validate the `analyzerConfigs` object in full, not just its namespace names.
 *
 * The valid shape at every depth is derived from the analyzer config *types*,
 * via their runtime embodiment: each analyzer's `DEFAULT_*_CONFIG`, collected in
 * `RUNTIME_DEFAULT_CONFIGS` (effectiveConfig.ts). There is no hand-maintained key
 * whitelist and no parallel JSON Schema — the default object is the type's own
 * value, so a key is "live" iff it exists at that path in the default. A key
 * anywhere in the tree that is not live throws through the same disposition as
 * an unknown top-level key: named by full dotted location, with its live
 * equivalent where one exists.
 *
 * `component` and `security` are the two historical phantom namespaces;
 * `component` moved to `react`, `security` had no live replacement. Below the
 * namespace, a handful of keys were renamed rather than removed (see
 * `RENAMED_ANALYZER_KEYS`); the rest of the phantom sub-keys the examples once
 * carried (`databasePatterns`, `ifElseChainThreshold`, …) have no live
 * equivalent and are rejected outright.
 */
function validateAnalyzerConfigs(
  analyzerConfigs: AuditConfig['analyzerConfigs'],
): string[] {
  const errors: string[] = [];
  if (analyzerConfigs === undefined || analyzerConfigs === null) return errors;
  if (typeof analyzerConfigs !== 'object' || Array.isArray(analyzerConfigs)) {
    errors.push('analyzerConfigs must be an object');
    return errors;
  }

  for (const ns of Object.keys(analyzerConfigs as Record<string, unknown>)) {
    const defaults = RUNTIME_DEFAULT_CONFIGS[ns];
    if (defaults === undefined) {
      errors.push(...validateAnalyzerNamespace(ns));
      continue;
    }
    const recognised = { ...defaults, ...(OPT_IN_CONFIG_SHAPES[ns] ?? {}) };
    errors.push(...validateAnalyzerSubKeys((analyzerConfigs as Record<string, unknown>)[ns], recognised, [ns]));
  }
  return errors;
}

/**
 * The kind of a config value, as a message names it; undefined for null or
 * undefined (a default of null takes any kind).
 * @param v - The value.
 * @returns `a list`, `an object`, `a number`, `a string` or `true or false`.
 */
function valueKind(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  if (Array.isArray(v)) return 'a list';
  if (typeof v === 'object') return 'an object';
  if (typeof v === 'number') return 'a number';
  if (typeof v === 'string') return 'a string';
  if (typeof v === 'boolean') return 'true or false';
  return typeof v;
}

/**
 * Recursively check that every key in `user` exists at the same path in
 * `defaults`. A nested object in `defaults` is descended into; arrays, scalars
 * and null are leaf values (their contents are not key-validated). `segments` is
 * the dotted path accumulated so far, namespace first.
 */
function validateAnalyzerSubKeys(
  user: unknown,
  defaults: Record<string, unknown>,
  segments: string[],
): string[] {
  const errors: string[] = [];
  if (user === null || typeof user !== 'object' || Array.isArray(user)) return errors;

  for (const key of Object.keys(user as Record<string, unknown>)) {
    if (!Object.prototype.hasOwnProperty.call(defaults, key)) {
      const fullSegments = [...segments, key];
      const fullPath = renderConfigKeyPath(['analyzerConfigs', ...fullSegments]);
      const target = RENAMED_ANALYZER_KEYS[fullSegments.join('.')];
      const removed = REMOVED_ANALYZER_KEYS[key];
      errors.push(
        removed !== undefined
          ? `${fullPath} ${removed}`
          : target !== undefined
          ? `${fullPath} is not recognised — the live key is "${renderConfigKeyPath(['analyzerConfigs', ...target.split('.')])}"`
          : `${fullPath} is not recognised and has no live equivalent — remove it`,
      );
      continue;
    }
    const defaultValue = defaults[key];
    // A value of another kind than its default's (`"^x"` where a list of patterns
    // belongs, `"1"` where a number does) would crash an analyzer or be silently
    // replaced by the default: refuse it, naming the key and the kind it takes.
    const userValue = (user as Record<string, unknown>)[key];
    const wanted = valueKind(defaultValue);
    const given = valueKind(userValue);
    if (wanted !== undefined && given !== undefined && wanted !== given) {
      errors.push(`${renderConfigKeyPath(['analyzerConfigs', ...segments, key])} must be ${wanted} like its default (${JSON.stringify(defaultValue)}), not ${given}`);
      continue;
    }
    if (defaultValue !== null && typeof defaultValue === 'object' && !Array.isArray(defaultValue)) {
      errors.push(...validateAnalyzerSubKeys(
        (user as Record<string, unknown>)[key],
        defaultValue as Record<string, unknown>,
        [...segments, key],
      ));
    }
  }
  return errors;
}

/**
 * Validate Spec-21 R3 detection mode config.
 * The `detection.mode` key is shared across analyzers that use provenance.
 */
function validateDetectionConfig(
  analyzerConfigs: Record<string, any> | undefined,
): string[] {
  const errors: string[] = [];
  if (!analyzerConfigs) return errors;

  const VALID_MODES = new Set(['hybrid', 'provenance', 'names']);
  const CONSUMERS = ['data-access', 'schema'];

  for (const name of CONSUMERS) {
    const cfg = analyzerConfigs[name];
    if (!cfg) continue;
    const detection = cfg.detection;
    if (detection == null) continue;
    if (typeof detection !== 'object' || Array.isArray(detection)) {
      errors.push(`analyzerConfigs.${name}.detection must be an object`);
      continue;
    }
    const mode = (detection as Record<string, unknown>).mode;
    if (mode !== undefined && (typeof mode !== 'string' || !VALID_MODES.has(mode))) {
      errors.push(
        `analyzerConfigs.${name}.detection.mode must be one of "hybrid", "provenance", "names" — got "${String(mode)}"`,
      );
    }
  }

  return errors;
}

/** The settings a path profile may override: each analyzer's settings, with the kinds their defaults take. */
const PROFILE_OVERRIDE_KINDS: ReadonlyMap<string, ReadonlySet<string>> = (() => {
  const kinds = new Map<string, Set<string>>();
  for (const [ns, defaults] of Object.entries(RUNTIME_DEFAULT_CONFIGS)) {
    for (const [key, value] of Object.entries({ ...defaults, ...(OPT_IN_CONFIG_SHAPES[ns] ?? {}) })) {
      const kind = valueKind(value);
      const set = kinds.get(key) ?? new Set<string>();
      if (kind !== undefined) set.add(kind);
      kinds.set(key, set);
    }
  }
  return kinds;
})();

/**
 * A path profile's override keys that no analyzer reads, or whose value is of
 * another kind than the setting takes. An override applies to the analyzers'
 * settings for the profile's files; a misspelt key applied to nothing.
 * @param name - The profile's name.
 * @param overrides - Its overrides.
 * @returns One message per bad key.
 */
function profileOverrideErrors(name: string, overrides: Record<string, unknown>): string[] {
  const errors: string[] = [];
  for (const [key, value] of Object.entries(overrides)) {
    if (key === 'excludeFromGate' || key === 'excludeFromAnalysis' || key === 'severityCap') continue;
    const kinds = PROFILE_OVERRIDE_KINDS.get(key);
    if (!kinds) {
      errors.push(`Path profile "${name}" : override "${key}" is no analyzer setting, so it would change nothing (settings such as "maxLinesPerMethod" or "requireFunctionDocs" are overridable)`);
      continue;
    }
    const given = valueKind(value);
    if (given !== undefined && kinds.size > 0 && !kinds.has(given)) {
      errors.push(`Path profile "${name}" : override "${key}" must be ${[...kinds].join(' or ')}, not ${given}`);
    }
  }
  return errors;
}

/**
 * Validate path profiles structure and values.
 */
function validatePathProfiles(profiles: PathProfile[] | undefined): string[] {
  const errors: string[] = [];

  if (!profiles || profiles.length === 0) return errors;

  if (!Array.isArray(profiles)) {
    errors.push('pathProfiles must be an array');
    return errors;
  }

  const seenNames = new Set<string>();
  const VALID_PROFILE_KEYS = new Set(['name', 'paths', 'overrides', 'builtin']);

  for (const profile of profiles) {
    // Check for unknown keys
    for (const key of Object.keys(profile)) {
      if (!VALID_PROFILE_KEYS.has(key)) {
        errors.push(`Unknown key in path profile "${profile.name || '(unnamed)'}" : "${key}"`);
      }
    }

    // name must be a non-empty string
    if (typeof profile.name !== 'string' || profile.name.trim().length === 0) {
      errors.push('Path profile "name" must be a non-empty string');
    }

    // paths must be a non-empty array of strings
    if (!Array.isArray(profile.paths) || profile.paths.length === 0) {
      errors.push(`Path profile "${profile.name || '(unnamed)'}" : "paths" must be a non-empty array of glob patterns`);
    } else {
      for (const p of profile.paths) {
        if (typeof p !== 'string') {
          errors.push(`Path profile "${profile.name}" : "paths" entries must be strings`);
          break;
        }
      }
    }

    // overrides must be an object
    if (typeof profile.overrides !== 'object' || profile.overrides === null || Array.isArray(profile.overrides)) {
      errors.push(`Path profile "${profile.name}" : "overrides" must be an object`);
    }

    // Reject the removed severityCap key and validate excludeFromGate (Spec-36 R4).
    // severityCap was the "soften a finding in place" mechanism that made findings
    // invisible without excluding the file; it is removed outright.
    if (profile.overrides && typeof profile.overrides === 'object' && !Array.isArray(profile.overrides)) {
      const overrides = profile.overrides as Record<string, unknown>;
      if (overrides.severityCap !== undefined) {
        errors.push(
          `Path profile "${profile.name}" : "severityCap" has been removed (Spec-36 R4). Use "excludeFromGate": true to exclude a file from the blocking gate instead of softening findings within it.`
        );
      }
      if (overrides.excludeFromGate !== undefined && typeof overrides.excludeFromGate !== 'boolean') {
        errors.push(
          `Path profile "${profile.name}" : "excludeFromGate" must be a boolean — got "${String(overrides.excludeFromGate)}"`
        );
      }
      errors.push(...profileOverrideErrors(profile.name, overrides));
    }

    // Check for duplicate names
    if (profile.name && seenNames.has(profile.name)) {
      errors.push(`Duplicate path profile name: "${profile.name}"`);
    }
    if (profile.name) {
      seenNames.add(profile.name);
    }
  }

  return errors;
}

// Re-export for convenience
export type { AuditConfig, ProjectFileConfig } from '../types.js';
