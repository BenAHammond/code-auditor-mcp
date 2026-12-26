/**
 * Declared design scale — Spec 55 R6.
 *
 * The off-scale rule must not infer a scale. It reads the project's *declared*
 * tokens — Tailwind theme `spacing.*` / `fontSize.*`, or CSS custom properties
 * named by the conventions the Tailwind v4 `@theme` classifier parses — and
 * treats only those as authoritative. Where a project declares no scale for a
 * family, the rule is notApplicable: a plain-CSS project that never opted into
 * a token system must not have its raw values judged against a scale it did not
 * choose.
 *
 * This module is intentionally free of analyzer and pipeline imports so that
 * both the styles rules (src/phase/rules/styles.ts, which judge raw values against the scale)
 * and the derived-applicability predicate in applicability.ts (which decides
 * whether the rule *can* fire at all) read the SAME scale definition. The two
 * consumers cannot drift — the same property that "declares a scale" for one
 * declares it for the other.
 */

/** The minimal token shape `buildDeclaredScale` needs. */
export interface StyleTokenLike {
  name: string;
  value: string;
  /** `built-in defaults` marks the bundled Tailwind fallback palette, not a
   *  project token. */
  file_path: string;
}

/** A declared design scale, derived from the project's own tokens. */
export interface DeclaredScale {
  /** px values of the project's spacing scale steps (margin/padding/gap). */
  spacing: Set<number>;
  /** px values of its named spacing tokens (`--space-gap: 3px`): not steps of
   *  the scale, but a value equal to one is the project's own, not off it. */
  spacingNamed: Set<number>;
  /** px values the project's font-size tokens declare (font-size). */
  fontSize: Set<number>;
  /** The token that holds each spacing step and font size, by px value, so a
   *  finding can name the token to use rather than its number. */
  tokenAt: { spacing: Map<number, string>; fontSize: Map<number, string> };
}

/** Parse a CSS length value to px-equivalent, or null if not parseable. @param raw The raw CSS length value. @returns The px-equivalent number, or null when unparseable. */
export function parseLengthToPx(raw: string): number | null {
  try {
    const v = raw.trim().toLowerCase();
    if (v === '0' || v === '0px') return 0;

    const match = v.match(/^(-?\d+(?:\.\d+)?)\s*(px|rem|em|%|vh|vw|pt|cm|mm)?$/);
    if (!match) return null;

    const num = parseFloat(match[1]);
    const unit = match[2] || 'px';

    // Approximate conversions (assuming 16px base for rem/em)
    switch (unit) {
      case 'px': return num;
      case 'rem': return num * 16;
      case 'em': return num * 16;
      case 'pt': return num * 1.333;
      case 'cm': return num * 37.795;
      case 'mm': return num * 3.7795;
      default: return null; // can't convert %/vh/vw without context
    }
  } catch {
    return null;
  }
}

/**
 * Classify a token name into the scale-family property it declares, or null if
 * the token does not belong to a scale family (colors, radii, tap targets).
 *
 * - Tailwind theme tokens carry explicit category names: `spacing.*`, `fontSize.*`.
 * - CSS custom properties use the Tailwind v4 `@theme` conventions: `--space-*`/
 *   `--spacing-*` → spacing, `--font-size-*`/`--text-*` → font-size. (`--font-*`
 *   is a font-*family* token, not a length, so it is deliberately excluded.)
 * @param name The token name to classify.
 * @returns The scale family the token declares, or null when unclassified.
 */
export function tokenScaleCategory(name: string): 'spacing' | 'font-size' | null {
  if (name.startsWith('spacing.')) return 'spacing';
  if (name.startsWith('fontSize.')) return 'font-size';
  if (name.startsWith('--')) {
    const bare = name.slice(2).toLowerCase();
    if (bare.startsWith('space-') || bare.startsWith('spacing-')) return 'spacing';
    // `--text-body--line-height` (and `--letter-spacing`, `--font-weight`) is the
    // Tailwind v4 companion of the `--text-body` size, not a size.
    if (bare.startsWith('text-') && bare.includes('--')) return null;
    if (bare === 'font-size' || bare.startsWith('font-size-') || bare.startsWith('text-')) return 'font-size';
  }
  return null;
}

/** A scale step's name: a number (`2`, `0.5`, `px`) or a t-shirt size (`sm`, `base`, `2xl`). */
const SCALE_STEP = /^(?:\d+(?:\.\d+)?|px|xs|sm|md|base|lg|xl|\d+x[sl])$/i;

/**
 * Whether a spacing token names a step of the scale (`spacing.2`,
 * `--space-sm`) rather than a one-off named size (`--spacing-app-header`, a
 * component size Tailwind v4 adds as an extra utility): only steps make up a
 * spacing scale a value can be off. Font-size tokens are not judged this way:
 * a typography scale is commonly named by role (`--text-caption`,
 * `--text-body`), and every `--text-*` size is a member.
 * @param name The token name, already classified as spacing.
 * @returns True when its key is a step name.
 */
export function isScaleStep(name: string): boolean {
  const key = name.replace(/^(?:spacing\.|--(?:spacing|space)-)/i, '');
  return key !== name && SCALE_STEP.test(key);
}

/**
 * Where an off-scale value sits on the scale, as one sentence for the finding:
 * the scale values either side of it, or the scale's end when it lies beyond.
 * @param px The value, in px.
 * @param values The scale's values in px, ascending, without duplicates.
 * @param named How the token holding a scale value is written where the finding is (`var(--space-3)`), or undefined to give that value in px.
 * @returns The sentence, e.g. "Nearest scale values: var(--space-3) (12px) or 16px."
 */
export function nearestScaleText(px: number, values: readonly number[], named: (value: number) => string | undefined = () => undefined): string {
  if (values.length === 0) return 'The scale declares no values.';
  const show = (value: number): string => {
    const ref = named(value);
    return ref ? `${ref} (${value}px)` : `${value}px`;
  };
  const smallest = values[0];
  const largest = values[values.length - 1];
  if (px > largest) return `It is above the largest scale value, ${show(largest)}.`;
  if (px < smallest) return `It is below the smallest scale value, ${show(smallest)}.`;
  const lower = [...values].reverse().find((s) => s < px) ?? smallest;
  const upper = values.find((s) => s > px) ?? largest;
  return `Nearest scale values: ${show(lower)} or ${show(upper)}.`;
}

/**
 * The scale values `nearestScaleText` names for `px`: the two around it, or
 * the end it is beyond.
 * @param px - The off-scale value.
 * @param values - The scale's values, ascending.
 * @returns The values the text names.
 */
export function nearestScaleValues(px: number, values: readonly number[]): number[] {
  if (values.length === 0) return [];
  const smallest = values[0];
  const largest = values[values.length - 1];
  if (px > largest) return [largest];
  if (px < smallest) return [smallest];
  return [[...values].reverse().find((s) => s < px) ?? smallest, values.find((s) => s > px) ?? largest];
}

/** Build the declared scale from the project's own token rows. @param tokens The project's style token rows. @returns The declared spacing/font-size scale. */
export function buildDeclaredScale(tokens: readonly StyleTokenLike[]): DeclaredScale {
  const scale: DeclaredScale = { spacing: new Set(), spacingNamed: new Set(), fontSize: new Set(), tokenAt: { spacing: new Map(), fontSize: new Map() } };
  /** Keep one token per value, the alphabetically first, so the name is the same every run. */
  const name = (at: Map<number, string>, px: number, token: string): void => {
    const held = at.get(px);
    if (held === undefined || token < held) at.set(px, token);
  };
  for (const t of tokens) {
    // Exclude the bundled Tailwind default palette (see buildTokenValueMap) — a
    // project that did not declare its own tokens has no declared scale.
    if (t.file_path === 'built-in defaults') continue;
    const category = tokenScaleCategory(t.name);
    if (!category) continue;
    const px = parseLengthToPx(t.value);
    if (px === null) continue;
    if (category === 'font-size') {
      scale.fontSize.add(px);
      name(scale.tokenAt.fontSize, px, t.name);
    } else if (isScaleStep(t.name)) {
      scale.spacing.add(px);
      name(scale.tokenAt.spacing, px, t.name);
    } else {
      scale.spacingNamed.add(px);
    }
  }
  return scale;
}

/** Whether the project declared *any* scale family (spacing or font-size). */
export function hasDeclaredScale(scale: DeclaredScale): boolean {
  return scale.spacing.size > 0 || scale.fontSize.size > 0;
}
