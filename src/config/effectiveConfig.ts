/**
 * Effective-config resolution for `print-config` (Spec 38 R1).
 *
 * The tool's config is a flat blob spread across several layers:
 *   - runtime defaults (each analyzer's `DEFAULT_*_CONFIG`),
 *   - project config (`analyzerConfigs[name]` in .codeauditor.json),
 *   - `_infra` (pathProfiles, files, projectRoot),
 *   - per-file path-profile overrides (resolved by glob).
 *
 * This module reconstructs, for a single file, the exact config the pipeline
 * hands to each analyzer — and names the source of every value, so a key that
 * silently drifted from its default (`minCorpus`, `schemas` vs `knownTables`,
 * `dbWrapperNames`) becomes visible instead of being archaeology.
 */

import { DEFAULT_ANALYZER_CONFIGS, DEFAULT_STYLES_CONFIG } from './defaults.js';
import { resolvePathProfile, type PathProfile } from './pathProfiles.js';
import type { Preset } from '../presets/presets.js';
import { RULE_REGISTRY } from '../analyzers/ruleRegistry.js';
import { RULE_ANALYZER } from '../phase/rules/registry.js';
import type { ThresholdSource } from '../types.js';

import { DEFAULT_SOLID_CONFIG } from './solidConfig.js';
import { DEFAULT_DRY_CONFIG } from './dryConfig.js';
import { DEFAULT_DATA_ACCESS_CONFIG } from '../languages/readers/dataAccessCandidates.js';
import { DEFAULT_CONVENTIONS_CONFIG } from './conventionsConfig.js';
import { DEFAULT_REACT_CONFIG } from '../analyzers/reactAnalyzer.js';
import { DEFAULT_SCHEMA_CONFIG } from '../analyzers/universal/schema/config.js';

/**
 * Where an effective config value came from: the built-in default, project or
 * lint config, an env var, a CLI flag, a named path profile or a named preset.
 * Reported per key by `computeEffectiveConfig`.
 */
export type ConfigSource =
  | 'default'
  | 'project-config'
  | 'project-lint-config'
  | 'env'
  | 'cli'
  | `path-profile:${string}`
  | `preset:${string}`;

/**
 * One resolved config key for a file: its effective value, which layer set it,
 * and whether it differs from the runtime default.
 */
export interface EffectiveKey {
  /** Dot-notation key (e.g. `solid.maxMethodsPerClass`). */
  key: string;
  value: unknown;
  source: ConfigSource;
  /** True when the effective value differs from the runtime default. */
  differsFromDefault: boolean;
  defaultValue?: unknown;
}

/**
 * The resolved config keys for one analyzer namespace (e.g. `solid`), as part
 * of an effective-config report.
 */
export interface EffectiveAnalyzerConfig {
  /** Kebab namespace matching pipeline visitor names. */
  namespace: string;
  keys: EffectiveKey[];
}

/**
 * What `computeEffectiveConfig` returns for one file: the path profiles that
 * matched, whether the file is excluded from the gate, and every resolved key
 * per analyzer plus the top-level keys, each with its source.
 */
export interface EffectiveConfigResult {
  filePath: string;
  relativePath: string;
  projectRoot: string;
  matchedProfiles: string[];
  excludeFromGate?: boolean;
  analyzers: EffectiveAnalyzerConfig[];
  topLevel: EffectiveKey[];
}

/**
 * Cross-domain has no flat `DEFAULT_*_CONFIG` export; its runtime defaults are
 * inline `??` fallbacks in CrossDomainAnalyzer. `schemaLifecycle` is always on.
 * `validatorBypass` and `coverage` are opt-in and intentionally absent here: the
 * rules gate on `ctx.thresholds[...]` (their `enabledBy`). Including them here
 * would make the always-merged phase thresholds flip the opt-in on, so every
 * audit would emit `no-validator-reachable`/`uncovered-risk` findings nobody
 * opted into.
 */
const CROSS_DOMAIN_DEFAULT: Record<string, unknown> = {
  schemaLifecycle: {
    enableWrittenNeverRead: true,
    enableReadNeverWritten: true,
    enableTransactionBoundaryRisk: true,
    txnTableMax: 4,
  },
};

/**
 * Opt-in sections: recognised by config validation, shaped as `defaults.ts`
 * documents them, but never merged into the runtime defaults — merging would
 * switch the opt-in rule on for everyone (see CROSS_DOMAIN_DEFAULT). Without
 * this, validation (which knows only the merged defaults) rejected the very
 * keys that turn these rules on, so no project could enable them.
 */
export const OPT_IN_CONFIG_SHAPES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  // Unset by default on purpose (defaults.ts): each language's reader decides
  // whether a file needs a header until a project chooses for all of them.
  documentation: { fileHeaders: false },
  'cross-domain': {
    validatorBypass: DEFAULT_ANALYZER_CONFIGS.crossDomain.validatorBypass,
    coverage: DEFAULT_ANALYZER_CONFIGS.crossDomain.coverage,
  },
};

/**
 * Runtime default config per kebab namespace. This is the ground truth that
 * each analyzer applies internally via `{ ...DEFAULT_X_CONFIG, ...config }`.
 *
 * `invariants` is intentionally absent — the invariants analyzer reads its
 * rules from the `.codeauditor.json` `rules` array, not `analyzerConfigs`.
 */
export const RUNTIME_DEFAULT_CONFIGS: Record<string, Record<string, unknown>> = {
  solid: DEFAULT_SOLID_CONFIG as unknown as Record<string, unknown>,
  dry: DEFAULT_DRY_CONFIG as unknown as Record<string, unknown>,
  'data-access': DEFAULT_DATA_ACCESS_CONFIG as unknown as Record<string, unknown>,
  documentation: DEFAULT_ANALYZER_CONFIGS.documentation as unknown as Record<string, unknown>,
  react: DEFAULT_REACT_CONFIG as unknown as Record<string, unknown>,
  styles: DEFAULT_STYLES_CONFIG as unknown as Record<string, unknown>,
  conventions: DEFAULT_CONVENTIONS_CONFIG as unknown as Record<string, unknown>,
  schema: DEFAULT_SCHEMA_CONFIG as unknown as Record<string, unknown>,
  'cross-domain': CROSS_DOMAIN_DEFAULT,
};

/** Classify a path profile's source. No built-in profiles ship, so every
 *  matched profile is a user-defined path profile. */
function profileSource(profile: PathProfile): ConfigSource {
  return `path-profile:${profile.name}`;
}

/**
 * Flatten a nested object to dot-notation. Arrays are treated as leaf values.
 *
 * @param value The nested object (or leaf value) to flatten.
 * @param prefix The dot-notation key prefix accumulated so far.
 * @returns A flat record mapping dot-notation keys to their leaf values.
 */
export function flatten(value: unknown, prefix = ''): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    out[prefix] = value;
    return out;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = prefix ? `${prefix}.${k}` : k;
    Object.assign(out, flatten(v, key));
  }
  return out;
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Flatten the ordered presets for one namespace into a merged flat object and
 * a per-key source map. Later presets win on key collision (including nested
 * keys, which flatten to distinct dot-notation entries so partial overrides
 * compose rather than clobber).
 */
function flattenPresetLayer(
  namespace: string,
  presets: Preset[],
): { flat: Record<string, unknown>; sourceByKey: Record<string, string> } {
  const flat: Record<string, unknown> = {};
  const sourceByKey: Record<string, string> = {};
  for (const preset of presets) {
    const fragment = preset.config[namespace];
    if (!fragment) continue;
    for (const [key, value] of Object.entries(flatten(fragment, namespace))) {
      flat[key] = value;
      sourceByKey[key] = preset.id;
    }
  }
  return { flat, sourceByKey };
}

/**
 * Compute the effective per-analyzer config for one file.
 *
 * Precedence (highest wins), mirroring pipeline.ts stage 2:
 *   path-profile overrides > project analyzerConfigs[name] > preset > runtime default
 *
 * `_infra` is infrastructure (pathProfiles, files, projectRoot) spread into
 * every visitor's config; it is surfaced in `topLevel` rather than re-listed
 * per analyzer.
 *
 * @param opts Resolution inputs: the file path, project root, analyzer configs,
 *   path profiles, ordered presets, and lint-sourced thresholds.
 * @returns The per-analyzer effective config with a per-key source for one file.
 */
export function computeEffectiveConfig(opts: {
  filePath: string;
  projectRoot: string;
  analyzerConfigs?: Record<string, unknown>;
  pathProfiles?: PathProfile[];
  /** Ordered presets; later presets win on key collision (Spec 38 R4). */
  presets?: Preset[];
  /** Lint-sourced thresholds (analyzerConfigs-shaped, e.g. `{ solid: { maxLinesPerMethod } }`),
   *  merged as a base under `analyzerConfigs` (Spec 50 R2). */
  lintConfig?: Record<string, unknown>;
}): EffectiveConfigResult {
  const { filePath, projectRoot, analyzerConfigs = {}, pathProfiles = [], presets = [], lintConfig = {} } = opts;

  const resolved = pathProfiles.length > 0
    ? resolvePathProfile(filePath, projectRoot, pathProfiles)
    : { overrides: {} as Record<string, unknown>, excludeFromGate: false as boolean, matchedProfileNames: [] as string[] };

  const relativePath = relativePosix(projectRoot, filePath);

  // Spec 68 §15 — no analyzer selection: every configured namespace is surfaced.
  const namespaces = Object.keys(RUNTIME_DEFAULT_CONFIGS);

  const analyzers: EffectiveAnalyzerConfig[] = namespaces.map((namespace) => {
    const defaults = RUNTIME_DEFAULT_CONFIGS[namespace] ?? {};
    const projectOverride = (analyzerConfigs[namespace] as Record<string, unknown>) ?? {};

    const flatDefaults = flatten(defaults, namespace);
    const flatPreset = flattenPresetLayer(namespace, presets);
    const flatProject = flatten(projectOverride, namespace);
    // Lint-sourced thresholds sit between project config and presets (Spec 50 R2).
    const flatLint = flatten((lintConfig[namespace] as Record<string, unknown>) ?? {}, namespace);
    // Path-profile overrides are flat and unnamespaced; the pipeline spreads
    // them into every visitor, so namespace them for display parity.
    const flatProfile = flatten(resolved.overrides, namespace);

    const merged = { ...flatDefaults, ...flatPreset.flat, ...flatLint, ...flatProject, ...flatProfile };
    const keys: EffectiveKey[] = Object.keys(merged)
      .sort()
      .map((key) => {
        const value = merged[key];
        const defaultValue = flatDefaults[key];
        const differs = !(key in flatDefaults) || !valuesEqual(value, defaultValue);
        let source: ConfigSource = 'default';
        if (key in flatProfile) {
          // Highest precedence — attribute to the last matching profile.
          const lastProfile = resolved.matchedProfileNames[resolved.matchedProfileNames.length - 1];
          const profile = pathProfiles.find((p) => p.name === lastProfile);
          source = profile ? profileSource(profile) : 'path-profile:unknown';
        } else if (key in flatProject) {
          source = 'project-config';
        } else if (key in flatLint) {
          source = 'project-lint-config';
        } else if (key in flatPreset.sourceByKey) {
          source = `preset:${flatPreset.sourceByKey[key]}`;
        }
        return {
          key,
          value,
          source,
          differsFromDefault: differs,
          defaultValue: key in flatDefaults ? defaultValue : undefined,
        };
      });

    return { namespace, keys };
  });

  return {
    filePath,
    relativePath,
    projectRoot,
    matchedProfiles: resolved.matchedProfileNames,
    excludeFromGate: resolved.excludeFromGate,
    analyzers,
    topLevel: [],
  };
}

/**
 * Top-level (non-analyzer) config keys with source tracking. `base` is
 * `getDefaultConfig()`; `project` is the config loaded from file/env/cli.
 *
 * @param base The default top-level config keys.
 * @param project The project's loaded config keys.
 * @returns An effective key per top-level key, each with its source tracked.
 */
export function computeTopLevelConfig(
  base: Record<string, unknown>,
  project: Record<string, unknown>,
): EffectiveKey[] {
  const keys = new Set<string>([...Object.keys(base), ...Object.keys(project)]);
  const out: EffectiveKey[] = [];
  for (const key of [...keys].sort()) {
    const baseValue = base[key];
    const projectValue = project[key];
    const hasProject = key in project && projectValue !== undefined;
    const value = hasProject ? projectValue : baseValue;
    const differs = hasProject && !valuesEqual(value, baseValue);
    out.push({
      key,
      value,
      // A key that equals its default is indistinguishable from unset — the
      // effective value is the default. Only a differing value is attributable
      // to project config.
      source: differs ? 'project-config' : 'default',
      differsFromDefault: differs,
      defaultValue: baseValue,
    });
  }
  return out;
}

function relativePosix(root: string, file: string): string {
  // Use path.relative then normalize separators for stable output.
  const rel = file.startsWith(root)
    ? file.slice(root.length).replace(/^[/\\]+/, '')
    : file;
  return rel.split('\\').join('/');
}

/**
 * Spec 50 R2 — enumerate every size threshold named by the rule registry and
 * name which config layer supplied its effective value.
 *
 * This is the run-level (non-file) counterpart to `computeEffectiveConfig`:
 * it has no filePath, so path-profile overrides are out of scope. Precedence
 * mirrors the pipeline: project-config > project-lint-config > preset > default.
 *
 * @param projectConfig   User-facing `analyzerConfigs` (.codeauditor.json + inline options).
 * @param lintThresholds  Dot-notation lint thresholds (`solid.maxLinesPerMethod`, …).
 * @param presets         Ordered presets; later presets win.
 * @param opts            Resolution inputs: project config, lint thresholds, presets.
 * @returns One `ThresholdSource` per named threshold, with its effective value.
 */
export function computeThresholdSources(opts: {
  projectConfig?: Record<string, unknown>;
  lintThresholds?: Record<string, number>;
  presets?: Preset[];
}): ThresholdSource[] {
  const { projectConfig = {}, lintThresholds = {}, presets = [] } = opts;

  // Flatten the ordered preset layer once into a merged flat map + source map.
  const flatPreset: Record<string, unknown> = {};
  const presetSourceByKey: Record<string, string> = {};
  for (const preset of presets) {
    for (const [namespace, fragment] of Object.entries(preset.config)) {
      for (const [key, value] of Object.entries(flatten(fragment, namespace))) {
        flatPreset[key] = value;
        presetSourceByKey[key] = preset.id;
      }
    }
  }

  const out: ThresholdSource[] = [];
  const seen = new Set<string>();

  for (const [id, entry] of Object.entries(RULE_REGISTRY)) {
    const analyzer = RULE_ANALYZER.get(id) ?? '';
    const defaults = RUNTIME_DEFAULT_CONFIGS[analyzer];
    if (!defaults) continue;

    const flatDefaults = flatten(defaults, analyzer);
    const flatProject = flatten(projectConfig[analyzer] ?? {}, analyzer);

    for (const threshold of entry.thresholds) {
      const fullKey = `${analyzer}.${threshold}`;
      if (seen.has(fullKey)) continue;
      seen.add(fullKey);

      const defaultValue = flatDefaults[fullKey];
      if (defaultValue === undefined) continue;

      let value: unknown = defaultValue;
      let source = 'default';
      if (fullKey in flatProject) {
        value = flatProject[fullKey];
        source = 'project-config';
      } else if (fullKey in lintThresholds) {
        value = lintThresholds[fullKey];
        source = 'project-lint-config';
      } else if (fullKey in flatPreset) {
        value = flatPreset[fullKey];
        source = `preset:${presetSourceByKey[fullKey]}`;
      }

      out.push({ key: fullKey, value, source, defaultValue });
    }
  }

  return out;
}
