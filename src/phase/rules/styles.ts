/**
 * Spec 68 §3.2 — the styles rules, migrated to `analyze(ctx)`.
 *
 * These eight rules were the DB-backed detectors of the deleted legacy styles
 * analyzer: value-drift, off-scale, token-bypass,
 * mechanism-fragmentation, mechanism-mixing, declaration-set-similarity,
 * z-index-sprawl, z-index-singleton. Now they read the `style-declarations`
 * fact and do pure comparison over plain data. The tree died with the file; the
 * per-file processors (`stylesCss.ts` / `stylesSource.ts`) pre-computed the
 * normalized declarations and design tokens, so `analyze` never touches a tree,
 * an adapter, or a source string.
 *
 * `undefined-class` (severity 'severe') is the ninth rule, exported separately
 * (`undefinedClassRule`): its `needs` adds the corpus-shaped `defined-classes`
 * fact (the `style_defined_classes` catalog) alongside `style-declarations`, so
 * it cannot share the eight rules' `StylesNeeds` tuple. It reads the fact's
 * `classUsage` against that catalog in memory (membership + Levenshtein ≤2
 * near-miss) and resolves candidates through the context's Tailwind class resolver (`ctx.tailwindClasses`)
 * singleton, seeded with the threaded `ctx.projectRoot` so the compile-probe
 * initializes on the phase path exactly as it did under the legacy reducer.
 * §15 re-homes the fail-open diagnostic here: when the probe cannot validate but
 * Tailwind is present on disk, the rule emits `undefined-class-disabled` on the
 * `ctx.emitDiagnostic` channel (byte-identical to the deleted `initTailwindProbe`)
 * instead of suppressing outright. A genuinely-undefined class with no
 * near-miss has no `Finding` shape: it is reported on the same channel as an
 * `undefined-class-not-found` coverage gap, never a finding.
 *
 * The detector logic was re-homed verbatim from the legacy styles analyzer
 * (since deleted). The re-home operates on the legacy *snake_case* `StyleDeclRow` (`raw_value`,
 * `normalized_value`, `file_path`, `token_ref`) so the detector bodies are
 * byte-identical to the pre-migration code; a `toDeclRow` adapter maps the
 * camelCase fact back onto that shape (`normalized_value` is the DB's
 * `JSON.stringify(NormalizedValue)` encoding). The two pure modules it reads —
 * `core/cssValues.ts` (value normalization) and `styleScale.ts` (the declared design
 * scale) — survive §15.
 *
 * Config resolution mirrors the legacy analyzer's `{...DEFAULT_STYLES_CONFIG,
 * ...config}` merge; the defaults are re-declared here (the legacy class is
 * deleted in §15) except `colorDeltaE`, which reads the single source
 * `DEFAULT_COLOR_DELTA_E` from `src/config/defaults.ts` (colour directive item
 * 2). The §10 bridge (`resolvePhaseThresholds`) already merges the
 * same default into `ctx.thresholds`, so the merge is idempotent in production
 * and load-bearing only for the parity test, which passes raw config to both
 * sides.
 */

import type { StyleDeclarationsFile, StylesDeclaration, StylesClassUsage, DefinedClassesFact, StyleMechanism, TailwindClassVerdicts } from '../../facts/styles.js';
import { declareNeeds } from '../languageCoverage.js';
import type { AnalysisContext, RuleDefinition, Finding, ColorValuesFact, ThresholdValues } from '../types.js';
import { remedyOf } from '../types.js';
import { ciede2000 } from '../colorMath.js';
import { DEFAULT_STYLES_CONFIG } from '../../config/defaults.js';
import { join } from 'node:path';
import type { Severity, Resolution } from '../../types.js';
import { RULE_REGISTRY } from '../../analyzers/ruleRegistry.js';
import { normalizeValue } from '../../core/cssValues.js';
import {
  buildDeclaredScale,
  nearestScaleText,
  nearestScaleValues,
  parseLengthToPx,
  type DeclaredScale,
} from '../../analyzers/universal/styleScale.js';

const META = RULE_REGISTRY;

/** The shared declaration for every styles rule in this slice. */
const STYLES_NEEDS = declareNeeds({
  typescript: { reads: ['style-declarations'] },
  go: { inapplicable: 'stylesheet-mechanism' },
  lua: { inapplicable: 'stylesheet-mechanism' },
  nonCode: { formats: ['css', 'scss', 'markup'], reads: ['style-declarations'] },
});
type StylesNeeds = typeof STYLES_NEEDS;

/** `value-drift` additionally reads the corpus-derived `color-values` fact
 *  (Spec 69 R4) — the CIELAB conversion the producer computed — so it cannot
 *  share `StylesNeeds`. Mirrors `undefinedClassRule`'s split below. */
const VALUE_DRIFT_NEEDS = declareNeeds({
  typescript: { reads: ['style-declarations', 'color-values'] },
  go: { inapplicable: 'stylesheet-mechanism' },
  lua: { inapplicable: 'stylesheet-mechanism' },
  nonCode: { formats: ['css', 'scss', 'markup'], reads: ['style-declarations', 'color-values'] },
});
type ValueDriftNeeds = typeof VALUE_DRIFT_NEEDS;

// ── Config surface (re-declared from DEFAULT_STYLES_CONFIG) ─────────────────

/** The config surface the migrated rules read (the finding-relevant subset). */
interface StylesConfig {
  colorDeltaE: number;
  scaleProperties: string[];
  zIndexMaxDistinct: number;
  mechanismFragmentationMinMechanisms: number;
  declarationSetMinDeclarations: number;
  declarationSetSimilarityThreshold: number;
  offScaleMinDeclarations: number;
  categoricalPropertyExclusions?: string[];
}

/** The styles rules' defaults, used for every threshold a config leaves unset. */
export const STYLES_DEFAULTS: StylesConfig = DEFAULT_STYLES_CONFIG;

/** Merge the (default-merged) thresholds onto the styles defaults. */
function resolveStylesConfig(t: ThresholdValues): StylesConfig {
  return { ...STYLES_DEFAULTS, ...(t as Record<string, unknown>) } as StylesConfig;
}

// ── Legacy DB-row shapes (snake_case — the re-home's internal form) ─────────

export interface StyleDeclRow {
  property: string;
  raw_value: string;
  normalized_value: string | null;
  mechanism: string;
  file_path: string;
  line: number;
  /** 1-indexed column, when the extractor recorded one. */
  column?: number;
  context: string | null;
  token_ref: string | null;
  /** The at-rules the declaration sits in (`@media (prefers-color-scheme: dark)`), or null at top level. */
  variant_context?: string | null;
  /** The Tailwind utility class it was expanded from (`rounded-[14px]`), for an arbitrary value. */
  source_class?: string;
}

interface StyleTokenRow {
  name: string;
  value: string;
  file_path: string;
  mechanism: string;
  /** Defined under a theme or condition, not as the token's base value. */
  theme_override?: boolean;
}

/** The camelCase fact → the legacy analyzer's snake_case row. `normalized_value`
 *  is the DB's `JSON.stringify(NormalizedValue)` encoding (styleIndexer.ts). */
function toDeclRow(d: StylesDeclaration): StyleDeclRow {
  return {
    property: d.property,
    raw_value: d.rawValue,
    normalized_value: d.normalizedValue ? JSON.stringify(d.normalizedValue) : null,
    mechanism: d.mechanism,
    file_path: d.filePath,
    line: d.line,
    ...(d.column !== undefined ? { column: d.column } : {}),
    context: d.context,
    token_ref: d.tokenRef,
    variant_context: d.variantContext,
    ...(d.sourceClass ? { source_class: d.sourceClass } : {}),
  };
}

function flattenDeclarations(files: readonly StyleDeclarationsFile[]): StyleDeclRow[] {
  const out: StyleDeclRow[] = [];
  for (const f of files) for (const d of f.declarations) out.push(toDeclRow(d));
  return out;
}

function flattenTokens(files: readonly StyleDeclarationsFile[]): StyleTokenRow[] {
  const out: StyleTokenRow[] = [];
  for (const f of files) for (const t of f.tokens) out.push({
    name: t.name,
    value: t.value,
    file_path: t.filePath,
    mechanism: t.mechanism,
    ...(t.themeOverride ? { theme_override: true } : {}),
  });
  return out;
}

function flattenClassUsage(files: readonly StyleDeclarationsFile[]): StylesClassUsage[] {
  const out: StylesClassUsage[] = [];
  for (const f of files) for (const u of f.classUsage) out.push(u);
  return out;
}

// ── Violation reporter (the legacy makeViolation, on the Finding shape) ─────

export interface StyleViolationClassification {
  severity: 'critical' | 'severe' | 'high';
  rule: string;
  symbol?: string;
  /** What to do, when no resolution says it. The phase path requires one or the other. */
  suggestion?: string;
  resolution?: Resolution;
  /** The column of the value the finding is about; 1 when unknown. */
  column?: number;
}

const STYLE_DISMISS = 'dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).';

export type StylesViolationReporter<R = Finding> = (
  filePath: string,
  line: number,
  message: string,
  classification: StyleViolationClassification,
) => R;

/** A finding at the value's column when the classification carries one, else column 1. */
const makeFinding: StylesViolationReporter = (filePath, line, message, classification) => {
  const f: Finding = {
    ruleId: classification.rule,
    severity: classification.severity as Severity,
    message,
    file: filePath,
    line,
    column: classification.column ?? 1,
    ...remedyOf({ rule: classification.rule, suggestion: classification.suggestion, resolution: classification.resolution }),
  };
  if (classification.symbol) f.symbol = classification.symbol;
  return f;
};

// ── Leaf helpers (re-homed from the legacy styles analyzer) ─────────────────

function declValueKey(d: StyleDeclRow): string {
  const prop = d.property ?? '';
  const val = d.normalized_value ?? d.raw_value ?? '';
  return val ? `${prop}: ${val}` : prop;
}

const TRIVIAL_VALUES = new Set([
  '0', '0px', '0rem', '0em', '0%', 'none', 'transparent',
  'inherit', 'initial', 'unset', 'currentcolor', 'auto',
  '100%', '50%',
]);

function isCategoricalByValues(decls: StyleDeclRow[]): boolean {
  for (const d of decls) {
    const v = d.raw_value.trim();
    if (!v) continue;
    if (/^-?\d/.test(v)) return false;
    if (/^#[0-9a-fA-F]{3,8}$/.test(v)) return false;
    if (/^(rgb|rgba|hsl|hsla)\(/.test(v)) return false;
    if (/^-?\d+(\.\d+)?(px|em|rem|vw|vh|vmin|vmax|%|ch|ex|cm|mm|in|pt|pc|deg|rad|turn|s|ms|dpi|dpcm|dppx|fr)$/.test(v)) return false;
    if (/^(calc|clamp|min|max)\(/.test(v)) return false;
  }
  return true;
}

function isColorProperty(property: string): boolean {
  const colorProps = new Set([
    'color', 'background-color', 'background', 'border-color',
    'border-top-color', 'border-right-color', 'border-bottom-color',
    'border-left-color', 'outline-color', 'fill', 'stroke',
    'text-decoration-color', 'caret-color', 'column-rule-color',
    'accent-color', 'scrollbar-color',
  ]);
  return colorProps.has(property);
}

// ── Detector 1: Value Drift ─────────────────────────────────────────────────

interface ColorValue {
  value: string;
  rgb: [number, number, number];
  lab: [number, number, number];
  filePath: string;
  line: number;
  property: string;
  normalizedValue: string | null;
  count: number;
}

/**
 * Group values whose pairwise distance is under `threshold`, transitively
 * (connected components, not centroids).
 * @param values - The distinct values.
 * @param threshold - The distance below which two values join one cluster.
 * @param distance - The distance between two values.
 * @returns The clusters, singletons included.
 */
export function clusterDistinctColors<T>(
  values: T[],
  threshold: number,
  distance: (a: T, b: T) => number,
): T[][] {
  const n = values.length;
  const parent = new Array<number>(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (distance(values[i], values[j]) < threshold) {
        const ri = find(i);
        const rj = find(j);
        if (ri !== rj) parent[ri] = rj;
      }
    }
  }
  const clusters = new Map<number, T[]>();
  for (let i = 0; i < n; i++) {
    const root = find(i);
    const list = clusters.get(root) ?? [];
    list.push(values[i]);
    clusters.set(root, list);
  }
  return [...clusters.values()];
}

function flagColorDriftMembers(
  driftClusters: ColorValue[][],
  property: string,
  report: StylesViolationReporter,
  distance: (a: [number, number, number], b: [number, number, number]) => number,
): Finding[] {
  const out: Finding[] = [];
  for (const cluster of driftClusters) {
    const canonical = [...cluster].sort(
      (a, b) => (b.count - a.count) || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0),
    )[0];
    for (const member of cluster) {
      if (member.value === canonical.value) continue;
      const d = distance(member.lab, canonical.lab);
      const symbolValue = member.normalizedValue ?? member.value;
      out.push(report(
        member.filePath,
        member.line,
        `Color drift in "${property}": "${member.value}" is near-identical to "${canonical.value}" ` +
        `(used ${canonical.count} time${canonical.count === 1 ? '' : 's'}, ΔE = ${d.toFixed(2)}). ` +
        `Consider using "${canonical.value}".`,
        {
          severity: 'high', rule: 'styles/value-drift', symbol: symbolValue ? `${member.property}: ${symbolValue}` : member.property,
          suggestion:
            `Replace "${member.value}" with "${canonical.value}" (or the token that holds it): a difference of ΔE ${d.toFixed(2)} is not one a reader can see. ` +
            `If the two colours are meant to differ, keep it and ${STYLE_DISMISS}`,
        },
      ));
    }
  }
  return out;
}

function detectColorDrift(
  property: string,
  colorDecls: ColorValuesFact[],
  cfg: StylesConfig,
  report: StylesViolationReporter,
): Finding[] {
  const byRgb = new Map<string, ColorValue>();
  for (const cv of colorDecls) {
    const key = cv.rgb.join(',');
    const existing = byRgb.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      byRgb.set(key, {
        value: cv.rawValue,
        rgb: cv.rgb,
        lab: cv.lab,
        filePath: cv.filePath,
        line: cv.line,
        property: cv.property,
        normalizedValue: cv.normalizedValue,
        count: 1,
      });
    }
  }
  const values = [...byRgb.values()];
  const clusters = clusterDistinctColors(values, cfg.colorDeltaE, (a, b) => ciede2000(a.lab, b.lab));
  const drift = clusters.filter((c) => c.length >= 2);
  if (drift.length === 0) return [];
  return flagColorDriftMembers(drift, property, report, ciede2000);
}

function detectValueDrift(
  byProperty: Map<string, StyleDeclRow[]>,
  colorValues: ColorValuesFact[],
  cfg: StylesConfig,
  report: StylesViolationReporter,
): Finding[] {
  const out: Finding[] = [];
  const exclusions = new Set(cfg.categoricalPropertyExclusions ?? []);
  const byPropertyColors = new Map<string, ColorValuesFact[]>();
  for (const cv of colorValues) {
    const list = byPropertyColors.get(cv.property) ?? [];
    list.push(cv);
    byPropertyColors.set(cv.property, list);
  }
  for (const [property, decls] of byProperty) {
    if (exclusions.has(property)) continue;
    if (isCategoricalByValues(decls)) continue;
    if (isColorProperty(property)) {
      out.push(...detectColorDrift(property, byPropertyColors.get(property) ?? [], cfg, report));
    }
  }
  return out;
}

// ── Detector 2: Off-Scale Values ────────────────────────────────────────────

function detectOffScaleValues(
  byProperty: Map<string, StyleDeclRow[]>,
  cfg: StylesConfig,
  declaredScale: DeclaredScale,
  report: StylesViolationReporter,
): Finding[] {
  const out: Finding[] = [];
  const hits = new Map<string, { decl: StyleDeclRow; label: string; scaleValues: number[]; tokenAt: Map<number, string>; properties: Set<string>; values: Map<string, number> }>();

  for (const property of cfg.scaleProperties) {
    const decls = byProperty.get(property);
    if (!decls || decls.length < cfg.offScaleMinDeclarations) continue;

    const isFontSize = property === 'font-size';
    const scaleSet = isFontSize ? declaredScale.fontSize : declaredScale.spacing;
    if (scaleSet.size === 0) continue;
    // A value one of the project's named spacing tokens declares is its own.
    const declaredValues = isFontSize ? scaleSet : new Set([...scaleSet, ...declaredScale.spacingNamed]);
    const scaleValues = [...scaleSet].sort((a, b) => a - b);
    const label = isFontSize ? 'font-size scale' : 'spacing scale';
    const tokenAt = isFontSize ? declaredScale.tokenAt.fontSize : declaredScale.tokenAt.spacing;

    const parsed: Array<{ decl: StyleDeclRow; px: number }> = [];
    for (const d of decls) {
      // A value that references a token (a Tailwind scale class, `var(--space-2)`) is on its scale.
      if (d.token_ref) continue;
      const px = parseLengthToPx(d.raw_value);
      if (px !== null) {
        parsed.push({ decl: d, px });
      }
    }

    if (parsed.length < cfg.offScaleMinDeclarations) continue;

    for (const { decl, px } of parsed) {
      if (px === 0 || declaredValues.has(px)) continue;
      // A shorthand (`margin: 13px`) arrives as its longhands, all at the
      // declaration's position: they are one finding, under the property as written.
      const key = [decl.file_path, decl.line, decl.column ?? 0, shorthandOf(property) ?? property].join('\0');
      const hit = hits.get(key) ?? { decl, label, scaleValues, tokenAt, properties: new Set<string>(), values: new Map<string, number>() };
      hit.properties.add(property);
      hit.values.set(decl.raw_value, px);
      hits.set(key, hit);
    }
  }

  for (const { decl, label, scaleValues, tokenAt, properties, values } of hits.values()) {
    const property = properties.size > 1 ? shorthandOf(decl.property) ?? decl.property : decl.property;
    const off = [...values].map(([raw, px]) => ({ raw, px }));
    // A scale value a token holds is named as that token, written the way it
    // is used where this declaration is (`var(--text-title)`, `theme(…)`).
    const named = (value: number): string | undefined => {
      const token = tokenAt.get(value);
      return token ? tokenReference(decl, token).text : undefined;
    };
    const nearest = (px: number): string => nearestScaleText(px, scaleValues, named);
    const where = off.length === 1
      ? `value: "${off[0].raw}" (${off[0].px}px) is not on the project's declared ${label}. ${nearest(off[0].px)}`
      : `values: ${off.map(({ raw, px }) => `"${raw}" (${px}px; ${nearest(px).replace(/\.$/, '')})`).join(', ')} are not on the project's declared ${label}.`;
    const raws = off.map(({ raw }) => `"${raw}"`).join(' and ');
    const tokens = [...new Set(off.flatMap(({ px }) => nearestScaleValues(px, scaleValues)))].map(named).filter((t): t is string => t !== undefined);
    const use = tokens.length > 0
      ? `Replace ${raws} with ${tokens.map((t) => `\`${t}\``).join(' or ')}, the project's nearest ${label} ${tokens.length === 1 ? 'token' : 'tokens'}, rather than another raw number. `
      : `Use a value on the project's ${label} instead of ${raws}, through the scale's token or utility class rather than a raw number. ${off.length === 1 ? `${nearest(off[0].px)} ` : ''}`;
    out.push(report(
      decl.file_path,
      decl.line,
      `Off-scale "${property}" ${where}`,
      {
        severity: 'high', rule: 'styles/off-scale', symbol: declValueKey({ ...decl, property }), column: decl.column,
        suggestion:
          use +
          `If the design needs this size, add it to the scale as a token and use that. ` +
          `If this value is deliberate (an optical adjustment, a size something outside the project fixes), keep it and ${STYLE_DISMISS}`,
      },
    ));
  }

  return out;
}

// ── Detector 4: Token Bypass ────────────────────────────────────────────────

/**
 * A raw value in the form token values are keyed by: lowercase, trimmed,
 * comma spacing removed, 3-digit hex expanded.
 * @param raw - The raw declaration value.
 * @returns The normalized value.
 */
export function normalizeForTokenMatch(raw: string): string {
  let v = raw.toLowerCase().trim();
  v = v.replace(/,\s+/g, ',');
  if (/^#[0-9a-f]{3}$/.test(v)) {
    v = '#' + v[1] + v[1] + v[2] + v[2] + v[3] + v[3];
  }
  return v;
}

/**
 * The value type recorded in a declaration's normalized-value JSON.
 * @param normalizedValue - The normalized-value JSON, or null.
 * @returns Its `type`, or null when absent or unparseable.
 */
export function parseNormalizedValueType(normalizedValue: string | null): string | null {
  if (!normalizedValue) return null;
  try {
    const nv = JSON.parse(normalizedValue) as { type: string };
    return nv.type;
  } catch {
    return null;
  }
}

/**
 * A declaration's value as a reader writes it: the normalized value when it
 * has a plain text form (a unitless React `height: 24` normalizes to `24px`),
 * else the raw value.
 * @param d The declaration.
 * @returns The value text.
 */
export function displayValue(d: Pick<StyleDeclRow, 'normalized_value' | 'raw_value'>): string {
  if (d.normalized_value) {
    try {
      const nv = JSON.parse(d.normalized_value) as unknown;
      if (typeof nv === 'string') return nv;
      const { value, unit } = (nv ?? {}) as { value?: unknown; unit?: unknown };
      if (typeof value === 'number') return `${value}${typeof unit === 'string' ? unit : ''}`;
      if (typeof value === 'string') return value;
    } catch {
      // not JSON: the raw value stands
    }
  }
  return d.raw_value;
}

/** A value that is a custom-property reference, with or without a fallback: `var(--surface-base)`. */
const VAR_REFERENCE = /^var\(\s*--[\w-]+\s*(?:,.*)?\)$/;

/**
 * The design token a raw declaration value duplicates, when the declaration
 * should have referenced it.
 * @param d - The declaration.
 * @param tokenValueMap - Normalized token values to their token.
 * @param categoricalExclusions - Properties never compared to tokens.
 * @param scaleProps - Properties judged by the scale rule instead.
 * @returns The bypassed token, or null.
 */
export function matchBypassToken(
  d: StyleDeclRow,
  tokenValueMap: Map<string, BypassToken[]>,
  categoricalExclusions: Set<string>,
  scaleProps: Set<string>,
): BypassToken | null {
  if (d.token_ref) return null;
  if (d.property.startsWith('--') || d.property.startsWith('$')) return null;
  if (categoricalExclusions.has(d.property)) return null;
  if (scaleProps.has(d.property)) return null;

  const normalized = normalizeForTokenMatch(d.raw_value);
  if (TRIVIAL_VALUES.has(normalized)) return null;
  // `var(--x)` already references a token; it cannot bypass one.
  if (VAR_REFERENCE.test(normalized)) return null;

  // A token of another kind holding the same value (`--row-pad-x: 9px` for a
  // `border-radius: 9px`) is a coincidence, not the token this property bypassed.
  const tokenInfo = tokenForProperty(d.property, tokenValueMap.get(normalized) ?? []);
  if (!tokenInfo) return null;

  if (tokenInfo.valueType !== null) {
    const declType = parseNormalizedValueType(d.normalized_value);
    if (declType !== null && declType !== tokenInfo.valueType) return null;
  }

  return tokenInfo;
}

/**
 * Normalized token values to the token that holds them, for token-bypass.
 * Skips the bundled Tailwind palette (not the project's tokens) and alias
 * tokens whose value is another token's `var(--…)`: an alias holds no raw value
 * a declaration could duplicate, and keying it would read `--alias: var(--base)`
 * backwards as "var(--base) should be --alias". A token with a base definition
 * (`:root`) is keyed by its base value only: its `.dark` or media-query override
 * is a per-theme state, so a raw value equal to it alone is not the token.
 * @param tokens - The project's style tokens.
 * @returns The lookup.
 */
export function buildTokenValueMap(
  tokens: StyleTokenRow[],
): Map<string, BypassToken[]> {
  const tokenValueMap = new Map<string, BypassToken[]>();
  const hasBase = new Set(tokens.filter((t) => !t.theme_override).map((t) => t.name));
  for (const t of tokens) {
    if (t.file_path === 'built-in defaults') continue;
    if (t.theme_override && hasBase.has(t.name)) continue;
    const key = normalizeForTokenMatch(t.value);
    if (VAR_REFERENCE.test(key)) continue;
    const normalizedTokenVal = normalizeValue(t.value, '__token__');
    const entry = { name: t.name, valueType: normalizedTokenVal?.type ?? null };
    tokenValueMap.set(key, [...(tokenValueMap.get(key) ?? []), entry]);
  }
  return tokenValueMap;
}

/** The shorthand a longhand property is one side or corner of (`border-top-left-radius` → `border-radius`, `top` → `inset`), or null. */
function shorthandOf(property: string): string | null {
  if (/^border-(top|bottom)-(left|right)-radius$/.test(property)) return 'border-radius';
  const side = /^(padding|margin|inset|scroll-margin|scroll-padding)-(top|right|bottom|left)$/.exec(property);
  if (side) return side[1];
  // `inset` expands to the bare sides. Callers rename only a group of several
  // longhands at one position, so a `top: 3px` written alone keeps its name.
  if (/^(top|right|bottom|left)$/.test(property)) return 'inset';
  const edge = /^border-(top|right|bottom|left)-(width|style|color)$/.exec(property);
  if (edge) return `border-${edge[2]}`;
  return property === 'row-gap' || property === 'column-gap' ? 'gap' : null;
}

/**
 * The Tailwind class that uses theme key `name` in place of an arbitrary-value
 * class: `rounded-[14px]` with `borderRadius.panel` is `rounded-panel`, with
 * `borderRadius.DEFAULT` it is `rounded`. Null when the class has no `[…]`.
 *
 * @param sourceClass - The arbitrary-value class as written, variants included.
 * @param name - The Tailwind theme key (`borderRadius.panel`).
 * @returns The class to write instead, or null when `sourceClass` has no arbitrary value.
 */
export function themeUtilityClass(sourceClass: string, name: string): string | null {
  const arbitrary = /-\[[^\]]*\]$/;
  if (!arbitrary.test(sourceClass)) return null;
  const key = name.split('.').slice(1).join('-');
  return key === 'DEFAULT' ? sourceClass.replace(arbitrary, '') : sourceClass.replace(arbitrary, `-${key}`);
}

/** The style mechanisms whose declarations are written in a stylesheet (where `theme(…)` applies). */
const STYLESHEET_MECHANISMS: ReadonlySet<StyleMechanism> = new Set<StyleMechanism>(['css', 'scss']);

/**
 * What to write in place of the raw value, where it is: `var(--x)` or `$x` for
 * a stylesheet token (inside the brackets of an arbitrary-value class, as
 * `leading-[var(--x)]`); for a Tailwind theme key, the utility class in a class
 * attribute and `theme(…)` in a stylesheet.
 */
function tokenReplacement(d: StyleDeclRow, name: string): string {
  const ref = tokenReference(d, name);
  if (ref.replaces === 'class') return `Replace the class \`${d.source_class}\` with \`${ref.text}\``;
  if (ref.replaces === 'theme-value') return `Replace "${d.raw_value}" with the theme value \`${name}\``;
  return `Replace "${d.raw_value}" with \`${ref.text}\``;
}

/**
 * How token `name` is written where declaration `d` is: `var(--x)` or `$x` for
 * a stylesheet token (inside the brackets of an arbitrary-value class, the
 * whole class); for a Tailwind theme key, the utility class in a class
 * attribute and `theme(…)` in a stylesheet. `replaces` says whether it stands
 * in for the value, the whole class, or (no form fits) names the theme key.
 */
function tokenReference(d: StyleDeclRow, name: string): { text: string; replaces: 'value' | 'class' | 'theme-value' } {
  if (name.startsWith('--') && d.source_class && /-\[[^\]]*\]$/.test(d.source_class)) {
    return { text: d.source_class.replace(/\[[^\]]*\]$/, `[var(${name})]`), replaces: 'class' };
  }
  if (name.startsWith('--')) return { text: `var(${name})`, replaces: 'value' };
  if (name.startsWith('$')) return { text: name, replaces: 'value' };
  const utility = d.source_class ? themeUtilityClass(d.source_class, name) : null;
  if (utility) return { text: utility, replaces: 'class' };
  if (STYLESHEET_MECHANISMS.has(d.mechanism as StyleMechanism)) return { text: `theme(${name})`, replaces: 'value' };
  return { text: name, replaces: 'theme-value' };
}

/** A design token a raw value can bypass. */
export interface BypassToken { name: string; valueType: string | null }

/** What a style value is for: the kinds a token and a property are compared by. */
type StyleKind = 'radius' | 'space' | 'size' | 'color' | 'type' | 'shadow';

/** Tailwind theme keys name their kind outright. */
const THEME_KINDS: ReadonlyArray<[RegExp, StyleKind]> = [
  [/^borderRadius\./, 'radius'], [/^(spacing|padding|margin|gap|inset)\./, 'space'],
  [/^(width|height|minWidth|maxWidth|minHeight|maxHeight|size)\./, 'size'],
  [/^(colors|textColor|backgroundColor|borderColor)\./, 'color'],
  [/^(fontSize|lineHeight|letterSpacing|fontWeight|fontFamily)\./, 'type'], [/^boxShadow\./, 'shadow'],
];

/** Name segments that say a token's kind, checked in this order. */
const SEGMENT_KINDS: ReadonlyArray<[RegExp, StyleKind]> = [
  [/^(radius|radii|rounded)$/, 'radius'],
  [/^(font|text|leading|tracking|weight|typography)$/, 'type'],
  [/^(shadow|elevation)$/, 'shadow'],
  [/^(pad|padding|margin|gap|space|spacing|inset|indent|gutter)$/, 'space'],
  [/^(height|width|size|min|max)$/, 'size'],
  [/^(color|colour|bg|background|fg|foreground|accent|surface|ink|fill|stroke)$/, 'color'],
];

/**
 * A token's kind from its name (`--radius-control` → radius,
 * `--cc-row-margin-y` → space, `borderRadius.card` → radius), or null when the
 * name does not say (`--brand`, `--cc-card`).
 */
function tokenKind(name: string): StyleKind | null {
  for (const [re, kind] of THEME_KINDS) if (re.test(name)) return kind;
  const segments = name.replace(/^--|^\$/, '').toLowerCase().split(/[-_.]+/);
  for (const [re, kind] of SEGMENT_KINDS) if (segments.some((s) => re.test(s))) return kind;
  return null;
}

/** A property's kind (`border-top-left-radius` → radius, `marginTop` → space), or null when any token may fit it. */
function propertyKind(cssOrJsxProperty: string): StyleKind | null {
  const property = cssOrJsxProperty.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  if (property.endsWith('radius')) return 'radius';
  if (/^(border|outline)(-(top|right|bottom|left))?-width$/.test(property)) return 'size';
  if (/^(padding|margin|gap|row-gap|column-gap|inset|top|right|bottom|left)(-|$)/.test(property)) return 'space';
  if (/^(width|height|min-width|max-width|min-height|max-height|flex-basis)$/.test(property)) return 'size';
  if (property === 'color' || property.endsWith('-color') || /^(background|fill|stroke)$/.test(property)) return 'color';
  if (/^(font-|line-height|letter-spacing)/.test(property)) return 'type';
  if (property.endsWith('shadow')) return 'shadow';
  return null;
}

/**
 * Of the tokens holding a value, the one a property should use: the last
 * declared of its kind, else the last whose kind is unknown. For a property of
 * no particular kind, the last declared of any.
 */
function tokenForProperty(property: string, candidates: readonly BypassToken[]): BypassToken | null {
  const want = propertyKind(property);
  if (want === null) return candidates.at(-1) ?? null;
  const lastFirst = [...candidates].reverse();
  return lastFirst.find((t) => tokenKind(t.name) === want)
    ?? lastFirst.find((t) => tokenKind(t.name) === null)
    ?? null;
}

function detectTokenBypass(
  declarations: StyleDeclRow[],
  tokenValueMap: Map<string, BypassToken[]>,
  cfg: StylesConfig,
  report: StylesViolationReporter,
): Finding[] {
  const out: Finding[] = [];
  if (tokenValueMap.size === 0) return out;

  const categoricalExclusions = new Set(cfg.categoricalPropertyExclusions ?? []);
  const scaleProps = new Set(cfg.scaleProperties ?? []);

  // A shorthand (`border-radius: 9px`) arrives as its longhands, all at the
  // declaration's position: report it once, under the property as written.
  const matches = new Map<string, { d: StyleDeclRow; tokenInfo: BypassToken; properties: Set<string> }>();
  for (const decl of declarations) {
    const tokenInfo = matchBypassToken(decl, tokenValueMap, categoricalExclusions, scaleProps);
    if (!tokenInfo) continue;
    const key = [decl.file_path, decl.line, decl.column ?? 0, decl.raw_value, tokenInfo.name, shorthandOf(decl.property) ?? decl.property].join('\0');
    const seen = matches.get(key);
    if (seen) seen.properties.add(decl.property);
    else matches.set(key, { d: decl, tokenInfo, properties: new Set([decl.property]) });
  }

  for (const { d: longhand, tokenInfo, properties } of matches.values()) {
    const d = properties.size > 1 ? { ...longhand, property: shorthandOf(longhand.property) ?? longhand.property } : longhand;
    out.push(report(
      d.file_path,
      d.line,
      `Token bypass: "${d.raw_value}" for "${d.property}" matches design ` +
      `token "${tokenInfo.name}" but was used as a raw value.`,
      {
        severity: 'high', rule: 'styles/token-bypass', symbol: declValueKey(d), column: d.column,
        resolution: {
          action: 'use-token',
          summary: `${tokenReplacement(d, tokenInfo.name)}, so it follows the token when the design changes. ` +
            `If the value only happens to equal "${tokenInfo.name}" and is a separate decision, dismiss this finding with that reason ` +
            '(`code-audit dismiss <fingerprint> --reason "…"`).',
          symbols: [tokenInfo.name], files: [d.file_path], lines: [d.line],
        },
      },
    ));
  }

  return out;
}

// ── Detector 5: Mechanism Fragmentation / Mixing ────────────────────────────

function flagPropertyValueFragmentation(
  declarations: StyleDeclRow[],
  minMechanisms: number,
  report: StylesViolationReporter,
): Finding[] {
  const out: Finding[] = [];
  // Per property+value: every declaration, by mechanism.
  const groups = new Map<string, Map<string, StyleDeclRow[]>>();

  for (const d of declarations) {
    // A declaration that references a token is what the others should consolidate
    // to, not one more mechanism fragmenting the value.
    if (d.token_ref) continue;
    const key = `${d.property}::${d.normalized_value ?? d.raw_value}`;
    const byMechanism = groups.get(key) ?? new Map<string, StyleDeclRow[]>();
    byMechanism.set(d.mechanism, [...(byMechanism.get(d.mechanism) ?? []), d]);
    groups.set(key, byMechanism);
  }

  for (const byMechanism of groups.values()) {
    if (byMechanism.size < minMechanisms) continue;
    // Most-used first; ties alphabetical, so the order is stable.
    const uses = [...byMechanism.entries()].sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b));
    const [majority, majoritySites] = uses[0];
    const [outlier, outlierSites] = uses[uses.length - 1];
    // The least-used mechanism is the odd one out when the most-used has four times its uses.
    const dominant = outlierSites.length * 4 <= majoritySites.length;
    const sample = dominant ? outlierSites[0] : majoritySites[0];
    const value = displayValue(sample);
    const counts = uses.map(([mechanism, s]) => `${mechanism} ${s.length}`).join(', ');
    const where = outlierSites.slice(0, 3).map(relativeSite).join(', ') + (outlierSites.length > 3 ? `, and ${outlierSites.length - 3} more` : '');
    out.push(report(
      sample.file_path,
      sample.line,
      `Mechanism fragmentation: "${sample.property}: ${value}" is applied through ${uses.length} mechanisms (${counts}).`,
      {
        severity: 'high', rule: 'styles/mechanism-fragmentation', symbol: declValueKey(sample),
        resolution: {
          action: 'consolidate-mechanism',
          summary: (dominant
            ? `Write the ${outlier} use${outlierSites.length > 1 ? 's' : ''} (${where}) through ${majority}, as the other ${majoritySites.length} are. `
            : `Pick one mechanism for "${sample.property}: ${value}" and move the other uses to it. `) +
            'If the mechanisms are split on purpose (a stylesheet for one part of the app, utility classes for another), ' +
            'dismiss this finding with that reason (`code-audit dismiss <fingerprint> --reason "…"`).',
          files: outlierSites.map((d) => d.file_path), lines: outlierSites.map((d) => d.line),
        },
      },
    ));
  }

  return out;
}

/** Where a declaration is, short enough for a message: the file's last two
 *  path segments and the line. */
function relativeSite(d: StyleDeclRow): string {
  return `${d.file_path.split('/').slice(-2).join('/')}:${d.line}`;
}

/**
 * Report each file that mixes at least `minMechanisms` style mechanisms.
 * @param declarations - All style declarations.
 * @param minMechanisms - The mechanism count that reports a file.
 * @param report - Builds a finding in the caller's shape.
 * @returns The findings.
 */
export function flagFileMechanismMixing<R>(
  declarations: StyleDeclRow[],
  minMechanisms: number,
  report: StylesViolationReporter<R>,
): R[] {
  const out: R[] = [];
  const fileMechs = new Map<string, Set<string>>();
  for (const d of declarations) {
    const mechs = fileMechs.get(d.file_path) || new Set();
    mechs.add(d.mechanism);
    fileMechs.set(d.file_path, mechs);
  }

  for (const [file, mechs] of fileMechs) {
    if (mechs.size < minMechanisms) continue;
    out.push(report(
      file,
      1,
      `Mechanism mixing: ${file} uses ${mechs.size} different style ` +
      `mechanisms (${[...mechs].sort().join(', ')}). ` +
      `Consolidate to fewer mechanisms for maintainability.`,
      {
        severity: 'high', rule: 'styles/mechanism-mixing',
        suggestion:
          `Move this file's styles to the one mechanism the project uses for this kind of code, so a reader knows where each style lives. ` +
          `If the file mixes them on purpose (utility classes layered over a component stylesheet), keep it and ${STYLE_DISMISS}`,
      },
    ));
  }

  return out;
}

// ── Detector 6: Declaration-Set Similarity ──────────────────────────────────

export interface DeclarationBlock {
  key: string;
  filePath: string;
  context: string;
  /** The at-rules around the block; '' at top level. */
  variant: string;
  line: number;
  declCount: number;
  valueSet: Set<string>;
  /** The declarations as written: each one's longhand keys (`padding` → its four sides), grouped by source position. */
  written: Set<string>[];
}

/**
 * Group declarations into blocks by file and selector context, keeping blocks
 * of at least `minDeclarations`.
 * @param declarations - All style declarations.
 * @param minDeclarations - The smallest block compared.
 * @returns The blocks with their property:value sets.
 */
export function buildDeclarationBlocks(
  declarations: StyleDeclRow[],
  minDeclarations: number,
): DeclarationBlock[] {
  const blocks = new Map<string, StyleDeclRow[]>();
  for (const d of declarations) {
    if (!d.context) continue;
    // A selector inside `@media (…)` is a different rule from the same selector outside it.
    const key = `${d.file_path}::${d.variant_context ?? ''}::${d.context}`;
    const list = blocks.get(key) || [];
    list.push(d);
    blocks.set(key, list);
  }

  return [...blocks.entries()]
    .map(([key, decls]) => {
      const keyOf = (d: StyleDeclRow) => `${d.property}:${d.normalized_value ?? d.raw_value}`;
      const valueSet = new Set(decls.map(keyOf));
      const byPosition = new Map<string, Set<string>>();
      for (const d of decls) {
        const at = `${d.line}:${d.column ?? ''}`;
        byPosition.set(at, (byPosition.get(at) ?? new Set()).add(keyOf(d)));
      }
      return {
        written: [...byPosition.values()],
        key,
        filePath: decls[0].file_path,
        context: decls[0].context!,
        variant: decls[0].variant_context ?? '',
        // The rule's first declaration, whatever order the rows arrived in.
        line: Math.min(...decls.map((d) => d.line)),
        declCount: decls.length,
        valueSet,
      };
    })
    .filter(b => b.declCount >= minDeclarations);
}

export type OrderedBlock = DeclarationBlock & { values: string[]; size: number };

export const prefixLen = (threshold: number, s: number) => s - Math.ceil(threshold * s) + 1;

/**
 * How two similar rules overlap, counted in declarations as written (a
 * `padding` is one, not its four sides): `have the same 5 declarations`, or
 * `share 4 declarations (".a" has 5, ".b" has 6)`.
 */
function sharedWritten(a: DeclarationBlock, b: DeclarationBlock): string {
  const inOther = (w: Set<string>, other: DeclarationBlock) => [...w].every((k) => other.valueSet.has(k));
  const sharedA = a.written.filter((w) => inOther(w, b)).length;
  const sharedB = b.written.filter((w) => inOther(w, a)).length;
  if (sharedA === a.written.length && sharedB === b.written.length) return `have the same ${sharedA} declarations`;
  return `share ${Math.min(sharedA, sharedB)} declarations ("${a.context}" has ${a.written.length}, "${b.context}" has ${b.written.length})`;
}

/**
 * Report pairs of declaration blocks whose property:value sets have Jaccard
 * similarity of at least `threshold`, via a prefix-filtered set join.
 * @param blockEntries - The blocks.
 * @param threshold - The Jaccard threshold.
 * @param report - Builds a finding in the caller's shape.
 * @returns The findings.
 */
export function flagSimilarBlockPairs<R>(
  blockEntries: DeclarationBlock[],
  threshold: number,
  report: StylesViolationReporter<R>,
): R[] {
  const n = blockEntries.length;
  if (n < 2) return [];

  const freq = new Map<string, number>();
  for (const b of blockEntries) {
    for (const v of b.valueSet) freq.set(v, (freq.get(v) ?? 0) + 1);
  }

  const ordered: OrderedBlock[] = blockEntries.map((b) => ({
    ...b,
    values: [...b.valueSet].sort(
      (x, y) => (freq.get(x)! - freq.get(y)!) || (x < y ? -1 : 1),
    ),
    size: b.valueSet.size,
  }));

  const inverted = buildInvertedIndex(ordered, threshold);
  const candidates = generateCandidates(ordered, inverted, threshold, n);
  return verifyCandidates(ordered, candidates, threshold, report);
}

/**
 * Index each block by the values in its rarest-first prefix.
 * @param ordered - Blocks with values sorted rarest-first.
 * @param threshold - The Jaccard threshold that sets prefix length.
 * @returns Value to the indices of blocks whose prefix holds it.
 */
export function buildInvertedIndex(ordered: OrderedBlock[], threshold: number): Map<string, number[]> {
  const inverted = new Map<string, number[]>();
  ordered.forEach((b, i) => {
    const p = Math.max(1, Math.min(prefixLen(threshold, b.size), b.size));
    for (let k = 0; k < p; k++) {
      const v = b.values[k];
      const list = inverted.get(v);
      if (list) list.push(i);
      else inverted.set(v, [i]);
    }
  });
  return inverted;
}

/**
 * Candidate block pairs that share a prefix value and pass the size filter.
 * @param ordered - Blocks with values sorted rarest-first.
 * @param inverted - The prefix index.
 * @param threshold - The Jaccard threshold.
 * @param n - The block count, for pair keys.
 * @returns Pair keys (`i * n + j`).
 */
export function generateCandidates(
  ordered: OrderedBlock[],
  inverted: Map<string, number[]>,
  threshold: number,
  n: number,
): Set<number> {
  const E = 1e-6;
  const candidates = new Set<number>();
  for (const [, idxs] of inverted) {
    for (let a = 0; a < idxs.length; a++) {
      for (let b = a + 1; b < idxs.length; b++) {
        const i = idxs[a];
        const j = idxs[b];
        const si = ordered[i].size;
        const sj = ordered[j].size;
        if (Math.min(si, sj) < threshold * Math.max(si, sj) - E) continue;
        candidates.add(i < j ? i * n + j : j * n + i);
      }
    }
  }
  return candidates;
}

/**
 * Report the candidate pairs whose exact Jaccard similarity meets `threshold`.
 * @param ordered - Blocks with values sorted rarest-first.
 * @param candidates - Pair keys from {@link generateCandidates}.
 * @param threshold - The Jaccard threshold.
 * @param report - Builds a finding in the caller's shape.
 * @returns The findings.
 */
export function verifyCandidates<R>(
  ordered: OrderedBlock[],
  candidates: Set<number>,
  threshold: number,
  report: StylesViolationReporter<R>,
): R[] {
  const n = ordered.length;
  const out: R[] = [];
  const reported = new Set<string>();
  const sortedCandidates = [...candidates].sort((x, y) => x - y);
  for (const enc of sortedCandidates) {
    const i = Math.floor(enc / n);
    const j = enc % n;
    const a = ordered[i];
    const b = ordered[j];
    if (a.key === b.key) continue;

    const pairKey = [a.key, b.key].sort().join('::');
    if (reported.has(pairKey)) continue;
    reported.add(pairKey);

    const intersection = new Set([...a.valueSet].filter(x => b.valueSet.has(x)));
    const union = new Set([...a.valueSet, ...b.valueSet]);
    const similarity = intersection.size / union.size;

    if (similarity >= threshold) {
      const shared = sharedWritten(a, b);
      const sameFile = a.filePath === b.filePath;
      out.push(report(
        a.filePath,
        a.line,
        sameFile
          ? `Declaration-set similarity: "${a.context}" (line ${a.line}) and "${b.context}" (line ${b.line}) in this file ${shared}.`
          : `Declaration-set similarity: "${a.context}" here and "${b.context}" at ${b.filePath}:${b.line} ${shared}: the rule is copied between files.`,
        {
          severity: 'high', rule: 'styles/declaration-set-similarity', symbol: `${a.context} & ${b.context}`,
          resolution: {
            action: 'merge-rules',
            summary: (sameFile
              ? `Write the shared declarations once: a combined selector \`${a.context}, ${b.context} { … }\` (or one class both elements use), and leave in each rule only what differs.`
              : `Keep the rule in one stylesheet and use it from the other (a shared class, or CSS modules' \`composes: … from '…'\`), so a change is made once. If the files are meant to stand alone (templates a generator copies out), dismiss this finding with that reason`) +
              (sameFile ? ' If the two must change independently, dismiss this finding with that reason' : '') +
              ' (`code-audit dismiss <fingerprint> --reason "…"`).',
            files: sameFile ? [a.filePath] : [a.filePath, b.filePath],
            lines: [a.line, b.line],
          },
        },
      ));
    }
  }
  return out;
}

function detectDeclarationSetSimilarity(
  declarations: StyleDeclRow[],
  cfg: StylesConfig,
  report: StylesViolationReporter,
): Finding[] {
  const blockEntries = buildDeclarationBlocks(declarations, cfg.declarationSetMinDeclarations);
  // Rules in different at-rule contexts cannot be merged into one rule, so
  // only blocks in the same context are compared.
  const byVariant = new Map<string, DeclarationBlock[]>();
  for (const b of blockEntries) byVariant.set(b.variant, [...(byVariant.get(b.variant) ?? []), b]);
  return [...byVariant.values()].flatMap((blocks) => flagSimilarBlockPairs(blocks, cfg.declarationSetSimilarityThreshold, report));
}

// ── Detector 7: Z-Index Inventory ───────────────────────────────────────────

function collectZIndexValues(decls: StyleDeclRow[]): Map<number, StyleDeclRow[]> {
  const values = new Map<number, StyleDeclRow[]>();
  for (const d of decls) {
    const num = parseInt(d.raw_value, 10);
    if (isNaN(num)) continue;
    const list = values.get(num) || [];
    list.push(d);
    values.set(num, list);
  }
  return values;
}

function detectZIndexSprawl(
  byProperty: Map<string, StyleDeclRow[]>,
  cfg: StylesConfig,
  report: StylesViolationReporter,
): Finding[] {
  const decls = byProperty.get('z-index');
  if (!decls || decls.length === 0) return [];
  const values = collectZIndexValues(decls);
  if (values.size === 0) return [];

  if (values.size > cfg.zIndexMaxDistinct) {
    const sortedVals = [...values.keys()].sort((a, b) => a - b);
    const sample = values.get(sortedVals[0])![0];
    return [report(
      sample.file_path,
      sample.line,
      `Z-index sprawl: ${values.size} distinct z-index values ` +
      `(${sortedVals.join(', ')}). Consider defining a z-index scale ` +
      `(e.g., $z-layers: (dropdown: 100, modal: 200, toast: 300)).`,
      {
        severity: 'high', rule: 'styles/z-index-sprawl', symbol: declValueKey(sample),
        suggestion: `Define the z-index layers once (tokens or CSS custom properties such as --z-dropdown, --z-modal, --z-toast) and replace the ${values.size} raw values with those names.`,
      },
    )];
  }

  return [];
}

function detectZIndexSingletons(
  byProperty: Map<string, StyleDeclRow[]>,
  report: StylesViolationReporter,
): Finding[] {
  const decls = byProperty.get('z-index');
  if (!decls || decls.length === 0) return [];
  const values = collectZIndexValues(decls);
  if (values.size === 0) return [];

  const out: Finding[] = [];
  for (const [val, list] of values) {
    if (list.length === 1 && values.size > 2) {
      const d = list[0];
      out.push(report(
        d.file_path,
        d.line,
        `Singleton z-index: z-index: ${val} is used only once. ` +
        `Consider whether this value belongs in a shared z-index scale.`,
        {
          severity: 'high', rule: 'styles/z-index-singleton', symbol: declValueKey(d), column: d.column,
          suggestion:
            `Use a layer from a shared z-index scale here instead of ${val}: named layers (dropdown, modal, toast) defined once as tokens or CSS custom properties, or the existing layer this element should sit with. ` +
            `If ${val} has to outrank something outside the project (a third-party widget), keep it and ${STYLE_DISMISS}`,
        },
      ));
    }
  }
  return out;
}

// ── Shared iteration ─────────────────────────────────────────────────────────

function groupDeclarationsByProperty(declarations: StyleDeclRow[]): Map<string, StyleDeclRow[]> {
  const byProperty = new Map<string, StyleDeclRow[]>();
  for (const d of declarations) {
    const list = byProperty.get(d.property) || [];
    list.push(d);
    byProperty.set(d.property, list);
  }
  return byProperty;
}

// ── The eight rules ─────────────────────────────────────────────────────────

const valueDrift: RuleDefinition<ValueDriftNeeds> = {
  id: 'styles/value-drift',
  analyzer: 'styles',
  needs: VALUE_DRIFT_NEEDS,
  severity: 'high',
  message: META['styles/value-drift'].message,
  docs: META['styles/value-drift'].docs,
  thresholds: META['styles/value-drift'].thresholds,
  samples: META['styles/value-drift'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveStylesConfig(ctx.thresholds);
    const declarations = flattenDeclarations(ctx.facts['style-declarations']);
    return detectValueDrift(groupDeclarationsByProperty(declarations), ctx.facts['color-values'], cfg, makeFinding);
  },
};

/**
 * The stylesheets each package's declared tokens govern: the scale off-scale
 * judges by, and the tokens token-bypass names. A file is judged against the
 * tokens of its own project (nearest package.json, Gemfile, go.mod,
 * pyproject.toml or Cargo.toml); a file whose project declares no tokens,
 * against the projects whose tokens it references (an app
 * using a shared design-system package); a file that references none of them
 * is not judged — its sizes answer to no scale the project declared.
 *
 * @param files - The per-file style facts.
 * @returns One group per scale: the files it judges and the tokens it is built from.
 */
function scaleScopes(files: readonly StyleDeclarationsFile[]): Array<{ files: StyleDeclarationsFile[]; tokens: StyleTokenRow[] }> {
  const rootOf = (f: StyleDeclarationsFile) => f.projectRoot ?? '';
  const tokensByRoot = new Map<string, StyleTokenRow[]>();
  const rootsOfToken = new Map<string, Set<string>>();
  for (const f of files) {
    const rows = flattenTokens([f]);
    if (rows.length === 0) continue;
    tokensByRoot.set(rootOf(f), [...(tokensByRoot.get(rootOf(f)) ?? []), ...rows]);
    for (const t of rows) rootsOfToken.set(t.name, (rootsOfToken.get(t.name) ?? new Set()).add(rootOf(f)));
  }
  const groups = new Map<string, { files: StyleDeclarationsFile[]; tokens: StyleTokenRow[] }>();
  for (const f of files) {
    let roots = tokensByRoot.has(rootOf(f)) ? [rootOf(f)] : [];
    if (roots.length === 0) {
      const used = new Set<string>();
      for (const d of f.declarations) for (const r of rootsOfToken.get(d.tokenRef ?? '') ?? []) used.add(r);
      roots = [...used].sort();
    }
    if (roots.length === 0) continue;
    const key = roots.join('\0');
    const group = groups.get(key) ?? { files: [], tokens: roots.flatMap((r) => tokensByRoot.get(r) ?? []) };
    group.files.push(f);
    groups.set(key, group);
  }
  return [...groups.values()];
}

const offScale: RuleDefinition<StylesNeeds> = {
  id: 'styles/off-scale',
  analyzer: 'styles',
  needs: STYLES_NEEDS,
  severity: 'high',
  message: META['styles/off-scale'].message,
  docs: META['styles/off-scale'].docs,
  thresholds: META['styles/off-scale'].thresholds,
  samples: META['styles/off-scale'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveStylesConfig(ctx.thresholds);
    const out: Finding[] = [];
    for (const { files, tokens } of scaleScopes(ctx.facts['style-declarations'])) {
      out.push(...detectOffScaleValues(
        groupDeclarationsByProperty(flattenDeclarations(files)),
        cfg,
        buildDeclaredScale(tokens.map((t) => ({ name: t.name, value: t.value, file_path: t.file_path }))),
        makeFinding,
      ));
    }
    return out;
  },
};

const tokenBypass: RuleDefinition<StylesNeeds> = {
  id: 'styles/token-bypass',
  analyzer: 'styles',
  needs: STYLES_NEEDS,
  severity: 'high',
  message: META['styles/token-bypass'].message,
  docs: META['styles/token-bypass'].docs,
  thresholds: META['styles/token-bypass'].thresholds,
  samples: META['styles/token-bypass'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveStylesConfig(ctx.thresholds);
    // A file is told to use only tokens its own package declares, or tokens it
    // already references: a separate site in the same repo never loads the
    // app's tokens, so `var(--app-token)` there would apply nothing.
    return scaleScopes(ctx.facts['style-declarations']).flatMap(({ files, tokens }) =>
      detectTokenBypass(flattenDeclarations(files), buildTokenValueMap(tokens), cfg, makeFinding));
  },
};

const mechanismFragmentation: RuleDefinition<StylesNeeds> = {
  id: 'styles/mechanism-fragmentation',
  analyzer: 'styles',
  needs: STYLES_NEEDS,
  severity: 'high',
  message: META['styles/mechanism-fragmentation'].message,
  docs: META['styles/mechanism-fragmentation'].docs,
  thresholds: META['styles/mechanism-fragmentation'].thresholds,
  samples: META['styles/mechanism-fragmentation'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveStylesConfig(ctx.thresholds);
    const declarations = flattenDeclarations(ctx.facts['style-declarations']);
    return flagPropertyValueFragmentation(declarations, cfg.mechanismFragmentationMinMechanisms, makeFinding);
  },
};

const mechanismMixing: RuleDefinition<StylesNeeds> = {
  id: 'styles/mechanism-mixing',
  analyzer: 'styles',
  needs: STYLES_NEEDS,
  severity: 'high',
  message: META['styles/mechanism-mixing'].message,
  docs: META['styles/mechanism-mixing'].docs,
  thresholds: META['styles/mechanism-mixing'].thresholds,
  samples: META['styles/mechanism-mixing'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveStylesConfig(ctx.thresholds);
    const declarations = flattenDeclarations(ctx.facts['style-declarations']);
    return flagFileMechanismMixing(declarations, cfg.mechanismFragmentationMinMechanisms, makeFinding);
  },
};

const declarationSetSimilarity: RuleDefinition<StylesNeeds> = {
  id: 'styles/declaration-set-similarity',
  analyzer: 'styles',
  needs: STYLES_NEEDS,
  severity: 'high',
  message: META['styles/declaration-set-similarity'].message,
  docs: META['styles/declaration-set-similarity'].docs,
  thresholds: META['styles/declaration-set-similarity'].thresholds,
  samples: META['styles/declaration-set-similarity'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveStylesConfig(ctx.thresholds);
    const declarations = flattenDeclarations(ctx.facts['style-declarations']);
    return detectDeclarationSetSimilarity(declarations, cfg, makeFinding);
  },
};

const zIndexSprawl: RuleDefinition<StylesNeeds> = {
  id: 'styles/z-index-sprawl',
  analyzer: 'styles',
  needs: STYLES_NEEDS,
  severity: 'high',
  message: META['styles/z-index-sprawl'].message,
  docs: META['styles/z-index-sprawl'].docs,
  thresholds: META['styles/z-index-sprawl'].thresholds,
  samples: META['styles/z-index-sprawl'].samples,
  analyze(ctx): Finding[] {
    const cfg = resolveStylesConfig(ctx.thresholds);
    const declarations = flattenDeclarations(ctx.facts['style-declarations']);
    return detectZIndexSprawl(groupDeclarationsByProperty(declarations), cfg, makeFinding);
  },
};

const zIndexSingleton: RuleDefinition<StylesNeeds> = {
  id: 'styles/z-index-singleton',
  analyzer: 'styles',
  needs: STYLES_NEEDS,
  severity: 'high',
  message: META['styles/z-index-singleton'].message,
  docs: META['styles/z-index-singleton'].docs,
  thresholds: META['styles/z-index-singleton'].thresholds,
  samples: META['styles/z-index-singleton'].samples,
  analyze(ctx): Finding[] {
    const declarations = flattenDeclarations(ctx.facts['style-declarations']);
    return detectZIndexSingletons(groupDeclarationsByProperty(declarations), makeFinding);
  },
};

// ── Detector 9: Undefined Class ─────────────────────────────────────────────
//
// Re-homed from the legacy analyzer's `collectUndefinedClassCandidates`
// / `flagUnresolvedClasses` / `createDefinedClassSuggester`, but against the
// camelCase `StylesClassUsage` + `DefinedClassesFact` facts instead of the
// snake_case DB rows and the batched `IN (...)` index lookup. The `defined-classes`
// producer already loads the full catalog (one row per class name), so membership
// and near-miss are in-memory over that fact — the same full-catalog scan the
// legacy suggester ran (`createDefinedClassSuggester` loads the whole table once).
//
// The compile-probe crosses too, now that `AnalysisContext` carries the threaded
// `projectRoot` (A1): `expander.init` builds the probe, `validateBatch` populates
// its cache, and `resolve()` reads that cache. The fail-open guard mirrors the
// legacy `initTailwindProbe` — when the probe cannot validate (no tailwindcss
// available) but Tailwind is present on disk, the detector suppresses its
// findings rather than shipping "class not found" on an authority-free resolver.

/** Suggests the nearest defined class (within edit distance 2) for one name. */
type DefinedClassSuggester = (name: string) => { name: string; filePath: string } | null;

/**
 * Edit distance between two strings, cut off above `maxDist`.
 * @param a - The first string.
 * @param b - The second string.
 * @param maxDist - The largest distance worth computing.
 * @returns The distance, or Infinity when it exceeds `maxDist`.
 */
export function levenshteinDistance(a: string, b: string, maxDist: number): number {
  if (Math.abs(a.length - b.length) > maxDist) return Infinity;
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j - 1], dp[i - 1][j], dp[i][j - 1]);
    }
  }
  return dp[m][n];
}

/** Full-catalog near-miss lookup over the `defined-classes` fact, ceiling 2 edits. */
function suggestDefinedClass(definedClasses: readonly DefinedClassesFact[]): DefinedClassSuggester {
  return (name: string) => {
    const lower = name.toLowerCase();
    let best: { name: string; filePath: string } | null = null;
    let bestDist = Infinity;
    for (const c of definedClasses) {
      const dist = levenshteinDistance(lower, c.className.toLowerCase(), 2);
      if (dist < bestDist) {
        bestDist = dist;
        best = { name: c.className, filePath: c.filePath };
      }
    }
    return bestDist <= 2 ? best : null;
  };
}

/**
 * True when a class-usage name is not a class to resolve: a component name
 * (PascalCase), a call, a number, a bracket fragment or punctuation left by
 * extraction.
 * @param name - The class name as used.
 * @returns True when the name should not be checked against defined classes.
 */
export function isUncheckableClassName(name: string): boolean {
  return /^[A-Z]/.test(name)
    || name.includes('(')
    || /^\d/.test(name)
    || name.startsWith('[') || name.startsWith(']')
    || name.endsWith('[') || name.endsWith(']')
    || /['`"${}?;!@#%^&*+=<>|\\,~]/.test(name);
}

/**
 * The near-miss finding for an undefined class one edit from a defined one: a
 * typo rather than a coverage gap, with a rename resolution.
 * @param report - Builds the finding in the caller's shape.
 * @param at - The usage's file, line and class name.
 * @param nearest - The defined class it nearly matches.
 * @returns The finding.
 */
export function nearMissClassFinding<R>(
  report: StylesViolationReporter<R>,
  at: { filePath: string; line: number; className: string },
  nearest: { name: string; filePath: string },
): R {
  const where = nearest.filePath ? ` (defined in ${nearest.filePath})` : '';
  return report(
    at.filePath,
    at.line,
    `Class "${at.className}" was not found in any read stylesheet or ` +
    `utility set — did you mean "${nearest.name}"${where}?`,
    {
      severity: 'severe',
      rule: 'styles/undefined-class',
      symbol: at.className,
      resolution: {
        action: 'use-defined-class',
        summary: `Rename "${at.className}" to the defined class "${nearest.name}"${where}.`,
        symbols: [nearest.name],
        files: [at.filePath, nearest.filePath],
        lines: [at.line],
      },
    },
  );
}

/** Filter class-usage rows down to candidates worth resolving — the static skip
 *  filters distinguishing definitions, known classes, and extraction artifacts
 *  from genuine consumptions of an unknown class. The `definedClasses` argument is
 *  always empty at the call site (the defined check is the deferred `definedSet`
 *  membership in `undefinedClassRule.analyze`), matching the legacy path. */
function collectUndefinedClassCandidates(
  classUsage: readonly StylesClassUsage[],
  definedClasses: Set<string>,
): { candidates: string[]; usageEntries: StylesClassUsage[] } {
  const seen = new Set<string>();
  const candidates: string[] = [];
  const usageEntries: StylesClassUsage[] = [];

  for (const u of classUsage) {
    const key = `${u.className}::${u.filePath}`;
    if (seen.has(key)) continue;
    seen.add(key);

    if (u.unresolvable) continue;
    if (u.mechanism === 'class' && /\.(css|scss)$/i.test(u.filePath)) continue;
    if (definedClasses.has(u.className)) continue;
    if (isUncheckableClassName(u.className)) continue;

    usageEntries.push(u);
    candidates.push(u.className);
  }

  return { candidates, usageEntries };
}

/** Flag unresolved class names: a near-miss of a defined class upgrades to a
 *  `severe` rename finding; a non-near-miss is a coverage gap, reported off the
 *  severity ladder as an `undefined-class-not-found` diagnostic (it never
 *  gates): the class may be defined by a mechanism the tool does not read. */
function flagUnresolvedClasses(
  usageEntries: readonly StylesClassUsage[],
  verdicts: TailwindClassVerdicts['byClass'],
  report: StylesViolationReporter,
  suggest: DefinedClassSuggester,
  emitDiagnostic: AnalysisContext<UndefinedClassNeeds>['emitDiagnostic'],
): Finding[] {
  const findings: Finding[] = [];
  for (const u of usageEntries) {
    const verdict = verdicts[u.className];
    if (verdict?.valid) continue;

    const nearest = suggest(verdict?.stripped ?? u.className);
    if (nearest) {
      findings.push(nearMissClassFinding(report, { filePath: u.filePath, line: u.line, className: u.className }, nearest));
      continue;
    }
    emitDiagnostic?.({
      analyzerName: 'styles',
      kind: 'undefined-class-not-found',
      message:
        `Class "${u.className}" was not found in any read stylesheet or ` +
        `utility set; it may be defined by a framework or runtime mechanism ` +
        `the tool does not read (Tailwind, CSS modules, styled-components, ` +
        `or a runtime-generated class), or it may be missing.`,
      file: u.filePath,
      line: u.line,
      details: { className: u.className },
    });
  }
  return findings;
}

/** The config surface `undefined-class` reads (the `tailwindClasses` custom set
 *  that seeds the expander's validation cache when no compile-probe is present). */
interface UndefinedClassConfig {
  tailwindClasses?: string[];
}

function resolveUndefinedClassConfig(t: ThresholdValues): UndefinedClassConfig {
  const tailwindClasses = (t as Record<string, unknown>).tailwindClasses;
  return { tailwindClasses: Array.isArray(tailwindClasses) ? (tailwindClasses as string[]) : undefined };
}

/** `styles/undefined-class` reads the class-usage half of `style-declarations`
 *  plus the corpus `defined-classes` catalog and the `unread-style-sources`
 *  list — a different fact set than the eight rules above, so it carries its
 *  own `Needs` tuple. The unread-source list is carried on each finding as
 *  `details.incompleteDefinitions` (Spec 45 R5). */
const UNDEFINED_CLASS_NEEDS = declareNeeds({
  typescript: { reads: ['style-declarations', 'defined-classes', 'unread-style-sources'] },
  go: { inapplicable: 'stylesheet-mechanism' },
  lua: { inapplicable: 'stylesheet-mechanism' },
  nonCode: { formats: ['css', 'scss', 'markup'], reads: ['style-declarations', 'defined-classes', 'unread-style-sources'] },
});
type UndefinedClassNeeds = typeof UNDEFINED_CLASS_NEEDS;

/** `styles/undefined-class`: a class name used in markup that no stylesheet in the tree defines. */
export const undefinedClassRule: RuleDefinition<UndefinedClassNeeds> = {
  id: 'styles/undefined-class',
  analyzer: 'styles',
  needs: UNDEFINED_CLASS_NEEDS,
  severity: 'severe',
  message: META['styles/undefined-class'].message,
  docs: META['styles/undefined-class'].docs,
  thresholds: META['styles/undefined-class'].thresholds,
  samples: META['styles/undefined-class'].samples,
  dispositions: [
    { key: 'clean', description: 'The class is defined in a read stylesheet or resolved utility set — not undefined.' },
    { key: 'undefined', description: 'The class is not defined in any read stylesheet or resolved utility set.' },
  ],
  /** Ask the project's Tailwind setup about every class no read stylesheet
   *  defines, before analyze: the compile probe is an external tool, so its
   *  answers reach the rule as data. */
  async prepare(ctx): Promise<TailwindClassVerdicts> {
    const { unresolved } = undefinedClassUsages(ctx.facts);
    const cfg = resolveUndefinedClassConfig(ctx.thresholds);
    const expander = await ctx.tailwindClasses({
      customClasses: cfg.tailwindClasses ? new Set(cfg.tailwindClasses) : undefined,
    });
    const setup = {
      configFailed: expander.configFailed,
      configFailureReason: expander.configFailureReason,
      hasTailwindConfig: expander.hasTailwindConfig,
      tailwindConfigPath: expander.tailwindConfigPath,
    };
    if (expander.configFailed && expander.hasTailwindConfig) return { ...setup, byClass: {} };
    // Batch-probe the genuinely undefined names (mirrors the legacy
    // `detectUndefinedClasses` step 3): `resolve()` only reads the probe cache,
    // so without this the compile-probe never runs and every utility resolves
    // invalid, sending them all to the near-miss suggester.
    if (unresolved.length > 0 && expander.probeReady) {
      await expander.validateBatch(unresolved.map((u) => u.className));
    }
    const byClass: TailwindClassVerdicts['byClass'] = {};
    for (const u of unresolved) {
      byClass[u.className] ??= { ...expander.resolve(u.className), stripped: expander.stripVariantPrefix(u.className) };
    }
    return { ...setup, byClass };
  },
  analyze(ctx): Finding[] {
    const { usageEntries, unresolved, definedClasses, definedSet } = undefinedClassUsages(ctx.facts);
    // The parity test drives the rule with a raw ctx that omits the corpus fact;
    // default it so the rule degrades to a plain undefined-class result there.
    const unread = ctx.facts['unread-style-sources'] ?? [];

    // Directive H — emit each candidate class usage with the disposition the
    // classifier assigns: defined → `clean`, otherwise `undefined`.
    for (const u of usageEntries) {
      ctx.emitCandidate?.({
        ruleId: 'styles/undefined-class',
        file: u.filePath,
        span: { line: u.line },
        disposition: definedSet.has(u.className) ? 'clean' : 'undefined',
      });
    }

    const verdicts = ctx.prepared as TailwindClassVerdicts | undefined;
    if (!verdicts) throw new Error('styles/undefined-class: analyze ran without its prepare step (no Tailwind verdicts)');

    // Fail-open (Spec 22 R1.3) — when the compile-probe cannot validate (no
    // tailwindcss available to compile against) but Tailwind is present on disk
    // (v4 CSS-first `@import "tailwindcss"` / `@theme`), a "class not found"
    // claim has no authority and must not ship. §15: instead of suppressing
    // outright, report `undefined-class-disabled` on the diagnostic channel —
    // byte-identical to the deleted legacy `initTailwindProbe` — so a rule that
    // cannot run says so rather than going silent.
    if (verdicts.configFailed && verdicts.hasTailwindConfig) {
      ctx.emitDiagnostic?.({
        analyzerName: 'styles',
        kind: 'undefined-class-disabled',
        message:
          `Tailwind probe unavailable (${verdicts.configFailureReason ?? 'unknown error'}) — ` +
          `undefined-class detection skipped. Classes defined only in Tailwind ` +
          `config will not be checked. Install tailwindcss in the project ` +
          `for full class validation.`,
        file: verdicts.tailwindConfigPath ?? join(ctx.projectRoot, 'package.json'),
        line: 1,
        details: { configFailureReason: verdicts.configFailureReason ?? 'unknown error' },
      });
      return [];
    }

    const findings = flagUnresolvedClasses(unresolved, verdicts.byClass, makeFinding, suggestDefinedClass(definedClasses), ctx.emitDiagnostic);

    // Spec 45 R5 — "undefined" reads as "not defined in any *read* stylesheet":
    // attach the unread-source list so a near-miss typo names the dialect(s) the
    // indexer could not parse, rather than asserting the class truly absent.
    if (unread.length > 0) {
      const incompleteDefinitions = unread.map((s) =>
        s.reason ? `${s.filePath} (${s.reason})` : s.filePath,
      );
      for (const f of findings) {
        f.details = { incompleteDefinitions };
      }
    }
    return findings;
  },
};

/**
 * The class usages undefined-class judges and which of them no read
 * stylesheet defines — the same selection for prepare and analyze.
 *
 * @param facts - The rule's facts.
 * @returns The candidate usages, the undefined ones, and the defined catalog.
 */
function undefinedClassUsages(facts: AnalysisContext<UndefinedClassNeeds>['facts']) {
  const classUsage = flattenClassUsage(facts['style-declarations']);
  const definedClasses = facts['defined-classes'];
  const { usageEntries } = collectUndefinedClassCandidates(classUsage, new Set());
  // Defined: a stylesheet's class, or a Tailwind class this audit expanded
  // through the project's theme (its declarations name it as their source),
  // so a theme utility is known even when the compile probe can't run.
  const definedSet = new Set(definedClasses.map((d) => d.className));
  for (const file of facts['style-declarations']) {
    for (const d of file.declarations) if (d.sourceClass) definedSet.add(d.sourceClass);
  }
  const unresolved = usageEntries.filter((u) => !definedSet.has(u.className));
  return { usageEntries, unresolved, definedClasses, definedSet };
}

/** The eight pure-data styles rules this slice migrates, in registry order.
 *  `undefined-class` is exported separately (`undefinedClassRule`) — its
 *  `needs` adds the corpus `defined-classes` fact, so it cannot share this
 *  `StylesNeeds` array's tuple type. `value-drift` (Spec 69 R4) likewise reads
 *  the derived `color-values` fact, so the array's element type is the union of
 *  the two `Needs` aliases rather than a single one. */
export const stylesRules: readonly RuleDefinition<StylesNeeds | ValueDriftNeeds>[] = [
  valueDrift,
  offScale,
  tokenBypass,
  mechanismFragmentation,
  mechanismMixing,
  declarationSetSimilarity,
  zIndexSprawl,
  zIndexSingleton,
];
