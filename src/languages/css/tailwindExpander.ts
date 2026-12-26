/**
 * Tailwind utility class expander — Spec 10.
 *
 * Expands Tailwind utility classes into normalized CSS declarations.
 * Uses design tokens from the config loader for value resolution.
 *
 * Three-tier resolution for values:
 *   1. Arbitrary values: mt-[17px] → margin-top: 17px
 *   2. Theme tokens: bg-blue-500 → background-color: #3b82f6
 *   3. Fixed scale: rounded-lg → border-radius: 8px
 */

import type { NormalizedDeclaration, StyleMechanism, NormalizedValue, TailwindThemeTokens } from '../../facts/styles.js';
import { normalizeValue, expandShorthand } from '../../core/cssValues.js';

// ---------------------------------------------------------------------------
// Utility-to-Property Mapping
// ---------------------------------------------------------------------------

/**
 * Maps Tailwind utility class prefixes to their CSS properties.
 * Some utilities map to multiple properties (e.g. p → padding on all 4 sides).
 */
interface UtilityMapping {
  /** Primary CSS property. */
  property: string;
  /** The properties it sets when that is more than `property` alone
   *  (`mx` → margin-left and margin-right). `property` names its value scale. */
  sides?: string[];
  /** True for utilities where the value is a color. */
  colorValue?: boolean;
  /** Prefix that should be stripped to get the actual value (e.g. "text-" prefix for font-size). */
  valuePrefix?: string;
}

const UTILITY_MAP: Record<string, UtilityMapping> = {
  // -- Spacing (margin / padding) -------------------------------------------
  'm': { property: 'margin' },
  'p': { property: 'padding' },
  'mt': { property: 'margin-top' },
  'mr': { property: 'margin-right' },
  'mb': { property: 'margin-bottom' },
  'ml': { property: 'margin-left' },
  'mx': { property: 'margin-left', sides: ['margin-left', 'margin-right'] },
  'my': { property: 'margin-top', sides: ['margin-top', 'margin-bottom'] },
  'pt': { property: 'padding-top' },
  'pr': { property: 'padding-right' },
  'pb': { property: 'padding-bottom' },
  'pl': { property: 'padding-left' },
  'px': { property: 'padding-left', sides: ['padding-left', 'padding-right'] },
  'py': { property: 'padding-top', sides: ['padding-top', 'padding-bottom'] },

  // -- Gap ------------------------------------------------------------------
  'gap': { property: 'gap' },
  'gap-x': { property: 'column-gap' },
  'gap-y': { property: 'row-gap' },

  // -- Colors ---------------------------------------------------------------
  'bg': { property: 'background-color', colorValue: true },
  'text': { property: 'color', colorValue: true },
  'border': { property: 'border-color', colorValue: true },
  'border-t': { property: 'border-top-color', colorValue: true },
  'border-r': { property: 'border-right-color', colorValue: true },
  'border-b': { property: 'border-bottom-color', colorValue: true },
  'border-l': { property: 'border-left-color', colorValue: true },
  'ring': { property: '--tw-ring-color', colorValue: true },
  'accent': { property: 'accent-color', colorValue: true },
  'fill': { property: 'fill', colorValue: true },
  'stroke': { property: 'stroke', colorValue: true },
  'placeholder': { property: 'placeholder-color', colorValue: true },
  'caret': { property: 'caret-color', colorValue: true },
  'divide': { property: 'border-color', colorValue: true },
  'shadow': { property: '--tw-shadow-color', colorValue: true },
  'outline': { property: 'outline-color', colorValue: true },

  // -- Typography -----------------------------------------------------------
  'font': { property: 'font-family' },
  'text-': { property: 'font-size', valuePrefix: 'text-' },
  'leading': { property: 'line-height' },
  'tracking': { property: 'letter-spacing' },
  'font-bold': { property: 'font-weight' },
  'font-semibold': { property: 'font-weight' },
  'font-medium': { property: 'font-weight' },
  'font-normal': { property: 'font-weight' },
  'font-light': { property: 'font-weight' },
  'font-extralight': { property: 'font-weight' },
  'font-thin': { property: 'font-weight' },
  'font-extrabold': { property: 'font-weight' },
  'font-black': { property: 'font-weight' },

  // -- Sizing ---------------------------------------------------------------
  'w': { property: 'width' },
  'min-w': { property: 'min-width' },
  'max-w': { property: 'max-width' },
  'h': { property: 'height' },
  'min-h': { property: 'min-height' },
  'max-h': { property: 'max-height' },
  'size': { property: 'width', sides: ['width', 'height'] },

  // -- Layout ---------------------------------------------------------------
  'top': { property: 'top' },
  'right': { property: 'right' },
  'bottom': { property: 'bottom' },
  'left': { property: 'left' },
  'inset': { property: 'inset' },
  'inset-x': { property: 'left', sides: ['left', 'right'] },
  'inset-y': { property: 'top', sides: ['top', 'bottom'] },
  'z': { property: 'z-index' },

  // -- Borders --------------------------------------------------------------
  'rounded': { property: 'border-radius' },
  'rounded-t': { property: 'border-top-left-radius', sides: ['border-top-left-radius', 'border-top-right-radius'] },
  'rounded-r': { property: 'border-top-right-radius', sides: ['border-top-right-radius', 'border-bottom-right-radius'] },
  'rounded-b': { property: 'border-bottom-right-radius', sides: ['border-bottom-right-radius', 'border-bottom-left-radius'] },
  'rounded-l': { property: 'border-bottom-left-radius', sides: ['border-top-left-radius', 'border-bottom-left-radius'] },
  'rounded-tl': { property: 'border-top-left-radius' },
  'rounded-tr': { property: 'border-top-right-radius' },
  'rounded-br': { property: 'border-bottom-right-radius' },
  'rounded-bl': { property: 'border-bottom-left-radius' },
  'border-': { property: 'border-width', valuePrefix: 'border-' },
  'border-t-': { property: 'border-top-width', valuePrefix: 'border-t-' },
  'border-r-': { property: 'border-right-width', valuePrefix: 'border-r-' },
  'border-b-': { property: 'border-bottom-width', valuePrefix: 'border-b-' },
  'border-l-': { property: 'border-left-width', valuePrefix: 'border-l-' },

  // -- Flexbox & Grid -------------------------------------------------------
  'flex-': { property: 'flex', valuePrefix: 'flex-' },
  'grow': { property: 'flex-grow' },
  'shrink': { property: 'flex-shrink' },
  'basis': { property: 'flex-basis' },
  'order': { property: 'order' },
  'col-span': { property: 'grid-column' },

  // -- Effects --------------------------------------------------------------
  'opacity': { property: 'opacity' },
  'shadow-': { property: 'box-shadow', valuePrefix: 'shadow-' },

  // -- Transforms -----------------------------------------------------------
  'scale': { property: 'scale' },
  'rotate': { property: 'rotate' },
  'translate-x': { property: 'transform' },
  'translate-y': { property: 'transform' },

  // -- Transition -----------------------------------------------------------
  'duration': { property: 'transition-duration' },
  'delay': { property: 'transition-delay' },
  'ease': { property: 'transition-timing-function' },
};

// ---------------------------------------------------------------------------
// Typography Scale (for font-weight, font-size, etc.)
// ---------------------------------------------------------------------------

const FONT_WEIGHT_MAP: Record<string, string> = {
  'thin': '100',
  'extralight': '200',
  'light': '300',
  'normal': '400',
  'medium': '500',
  'semibold': '600',
  'bold': '700',
  'extrabold': '800',
  'black': '900',
};

const ROUNDED_SCALE: Record<string, string> = {
  'none': '0px',
  'sm': '2px',
  '': '4px',
  'DEFAULT': '4px',
  'md': '6px',
  'lg': '8px',
  'xl': '12px',
  '2xl': '16px',
  '3xl': '24px',
  'full': '9999px',
};

// ---------------------------------------------------------------------------
// Variant prefixes (state / responsive)
// ---------------------------------------------------------------------------

/**
 * Known variant prefixes that signal a state or responsive breakpoint.
 * Everything before the last colon in a compound variant like
 * `sm:hover:bg-red-500` is treated as variantContext.
 */
const KNOWN_VARIANTS = new Set([
  // Responsive
  'sm', 'md', 'lg', 'xl', '2xl',
  // State
  'hover', 'focus', 'focus-visible', 'focus-within', 'active',
  'visited', 'target', 'first', 'last', 'only', 'odd', 'even',
  'first-of-type', 'last-of-type', 'only-of-type', 'empty',
  'disabled', 'enabled', 'checked', 'indeterminate', 'default',
  'required', 'valid', 'invalid', 'in-range', 'out-of-range',
  'placeholder-shown', 'autofill', 'read-only',
  // Pseudo-elements
  'before', 'after', 'first-letter', 'first-line', 'marker', 'selection',
  'file', 'backdrop',
  // Media / preference
  'dark', 'light', 'motion-safe', 'motion-reduce',
  'contrast-more', 'contrast-less', 'portrait', 'landscape',
  'print', 'supports',
  // Group / peer
  'group-hover', 'group-focus', 'peer-hover', 'peer-focus',
]);

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Expand a single Tailwind utility class into normalized declarations.
 *
 * @param className - The utility class (e.g. "bg-blue-500", "mt-4", "hover:bg-red-500")
 * @param tokens - Theme tokens from config loader (or defaults)
 * @param filePath - Source file path (for the declaration)
 * @param line - Line number (for the declaration)
 * @returns Array of NormalizedDeclaration, or empty if the class can't be expanded.
 */
export function expandUtility(
  className: string,
  tokens: TailwindThemeTokens,
  filePath: string,
  line: number,
): NormalizedDeclaration[] {
  const trimmed = className.trim();
  if (!trimmed) return [];

  // Strip variant prefix to get the base utility
  const { baseUtility, variantContext } = splitVariants(trimmed);
  const mechanism: StyleMechanism = 'tailwind';

  // Try arbitrary value first: bg-[#ff0000], mt-[17px], w-[calc(100%-1rem)]
  const arbitraryResult = expandArbitrary(baseUtility, tokens, filePath, line, mechanism, variantContext);
  if (arbitraryResult) return arbitraryResult.map((d) => ({ ...d, sourceClass: trimmed }));

  // Try standard utility expansion
  const standardResult = expandStandard(baseUtility, tokens, filePath, line, mechanism, variantContext)?.map((d) => ({ ...d, sourceClass: trimmed }));
  if (standardResult.length > 0) return standardResult;

  // Special cases: predefined utilities without values
  const staticResult = expandStatic(baseUtility, filePath, line, mechanism, variantContext);
  if (staticResult) return staticResult;

  return [];
}

/**
 * Expand variant-prefixed declarations by applying variantContext.
 * This is a convenience wrapper that first expands the utility, then
 * applies the variant context.
 *
 * @param variantPrefix - e.g. "hover", "sm:dark"
 * @param declarations - Declarations to apply the variant to
 * @returns Declarations with the variant context applied.
 */
export function expandVariant(
  variantPrefix: string,
  declarations: NormalizedDeclaration[],
): NormalizedDeclaration[] {
  const prefix = variantPrefix.endsWith(':') ? variantPrefix.slice(0, -1) : variantPrefix;
  return declarations.map((d) => ({
    ...d,
    variantContext: d.variantContext
      ? `${prefix}:${d.variantContext}`
      : prefix,
  }));
}

// ---------------------------------------------------------------------------
// Internal: Variant splitting
// ---------------------------------------------------------------------------

function splitVariants(className: string): { baseUtility: string; variantContext: string | null } {
  // Split on the LAST colon that separates known variants from the utility
  // e.g. "hover:bg-red-500" → variant="hover", utility="bg-red-500"
  // e.g. "sm:hover:bg-red-500" → variant="sm:hover", utility="bg-red-500"
  // e.g. "bg-red-500" → no variant

  const parts = className.split(':');

  // If no colon, it's a plain utility
  if (parts.length === 1) {
    return { baseUtility: className, variantContext: null };
  }

  // Walk from the end: the last part is always the utility
  // Everything before it is the variant chain
  const variantParts: string[] = [];
  let utilityIndex = parts.length - 1;

  for (let i = parts.length - 2; i >= 0; i--) {
    const part = parts[i];
    // Check if this part (and the remaining prefix) are all variants
    if (KNOWN_VARIANTS.has(part)) {
      variantParts.unshift(part);
    } else {
      // Not a known variant — it's part of the utility
      utilityIndex = i;
      break;
    }
  }

  const baseUtility = parts.slice(utilityIndex).join(':');
  const variantContext = variantParts.length > 0 ? variantParts.join(':') : null;

  return { baseUtility, variantContext };
}

// ---------------------------------------------------------------------------
// Internal: Arbitrary values
// ---------------------------------------------------------------------------

function expandArbitrary(
  utility: string,
  tokens: TailwindThemeTokens,
  filePath: string,
  line: number,
  mechanism: StyleMechanism,
  variantContext: string | null,
): NormalizedDeclaration[] | null {
  // Match utility-[value] or utility/modifier-[value]
  const match = utility.match(/^([a-z-]+?)(?:\/[\d.]+)?-\[(.+)\]$/);
  if (!match) return null;

  const prefix = match[1];
  const rawValue = match[2];

  // Find the mapping for this utility prefix
  const mapping = findMapping(prefix);
  if (!mapping) return null;

  // One declaration per property it sets (`mx-[3px]` → margin-left and
  // margin-right), each shorthand expanded to its sides (`p-[8px]` → four
  // paddings) exactly as the same value in a stylesheet or a theme class is.
  return buildDeclarations({ property: mapping.property, sides: mapping.sides, rawValue, filePath, line, mechanism, variantContext });
}

// ---------------------------------------------------------------------------
// Internal: Standard utilities
// ---------------------------------------------------------------------------

function expandStandard(
  utility: string,
  tokens: TailwindThemeTokens,
  filePath: string,
  line: number,
  mechanism: StyleMechanism,
  variantContext: string | null,
): NormalizedDeclaration[] {
  // Every key the class starts with, longest first; the first whose scale
  // resolves the value wins. `text-red-500` matches `text-` (font size) before
  // `text` (color); the font-size scale has no `red-500`, so the color does.
  for (const key of matchingKeys(utility)) {
    const decls = expandWithKey(utility, key, { tokens, filePath, line, mechanism, variantContext });
    if (decls.length > 0) return decls;
  }
  return [];
}

/** Where a class sits and the theme it resolves against. */
interface ExpandContext {
  tokens: TailwindThemeTokens;
  filePath: string;
  line: number;
  mechanism: StyleMechanism;
  variantContext: string | null;
}

/** The declarations `utility` gives when read as `key` plus a value; empty when the key's scale has no such value. */
function expandWithKey(utility: string, key: string, ctx: ExpandContext): NormalizedDeclaration[] {
  const { tokens, filePath, line, mechanism, variantContext } = ctx;
  const mapping = UTILITY_MAP[key];
  // `p-2` → `2`: a key without its own trailing dash is followed by one.
  let value = mapping.valuePrefix
    ? utility.slice(mapping.valuePrefix.length)
    : utility.slice(key.length + (key.endsWith('-') ? 0 : 1));

  // `/N` is a color's opacity (`bg-red-500/50`), or a fraction elsewhere (`w-1/2` → 50%).
  let opacity: string | null = null;
  const slashIdx = value.lastIndexOf('/');
  if (slashIdx > 0 && /^\d+$/.test(value.slice(slashIdx + 1))) {
    if (!mapping.colorValue) {
      const [num, den] = [Number(value.slice(0, slashIdx)), Number(value.slice(slashIdx + 1))];
      if (!Number.isInteger(num) || !den) return [];
      return buildDeclarations({ property: mapping.property, sides: mapping.sides, rawValue: `${+(num / den * 100).toFixed(6)}%`, filePath, line, mechanism, variantContext });
    }
    opacity = value.slice(slashIdx + 1);
    value = value.slice(0, slashIdx);
  }

  const resolvedValue = mapping.colorValue
    ? resolveColorValue(value, tokens)
    : resolveSpacingValue(value, tokens, mapping.property)
      ?? (mapping.property.endsWith('radius') ? ROUNDED_SCALE[value] : undefined)
      ?? (mapping.property === 'font-weight' ? FONT_WEIGHT_MAP[value] : undefined);
  if (!resolvedValue) return [];
  return buildDeclarations({ property: mapping.property, sides: mapping.sides, rawValue: resolvedValue, filePath, line, mechanism, variantContext, opacity, tokenRef: themeTokenRef(mapping, value, tokens) });
}

function buildDeclarations(opts: {
  property: string;
  sides?: string[];
  rawValue: string;
  filePath: string;
  line: number;
  mechanism: StyleMechanism;
  variantContext: string | null;
  opacity?: string | null;
  tokenRef?: string | null;
}): NormalizedDeclaration[] {
  const { property, sides, rawValue, filePath, line, mechanism, variantContext, opacity, tokenRef = null } = opts;
  // A color opacity modifier is kept on the value (`bg-red-500/50`).
  const finalValue = opacity ? `${rawValue}/${opacity}` : rawValue;
  // One declaration per property the utility sets (`mx-4` → margin-left and
  // margin-right), each with its shorthand expanded (`p-2` → four paddings).
  return (sides ?? [property]).flatMap((side) =>
    expandShorthand(side, finalValue, normalizeValue(finalValue, side)).map((e) => ({
      property: e.property,
      rawValue: e.rawValue,
      normalizedValue: e.normalizedValue,
      mechanism,
      filePath,
      line,
      context: null,
      variantContext,
      tokenRef,
    })),
  );
}

// ---------------------------------------------------------------------------
// Internal: Static utilities (no value)
// ---------------------------------------------------------------------------

interface StaticUtility {
  declarations: Array<{ property: string; value: string }>;
}

const STATIC_UTILITIES: Record<string, StaticUtility> = {
  'block': { declarations: [{ property: 'display', value: 'block' }] },
  'inline': { declarations: [{ property: 'display', value: 'inline' }] },
  'inline-block': { declarations: [{ property: 'display', value: 'inline-block' }] },
  'flex': { declarations: [{ property: 'display', value: 'flex' }] },
  'inline-flex': { declarations: [{ property: 'display', value: 'inline-flex' }] },
  'grid': { declarations: [{ property: 'display', value: 'grid' }] },
  'inline-grid': { declarations: [{ property: 'display', value: 'inline-grid' }] },
  'hidden': { declarations: [{ property: 'display', value: 'none' }] },
  'table': { declarations: [{ property: 'display', value: 'table' }] },
  'flow-root': { declarations: [{ property: 'display', value: 'flow-root' }] },
  'contents': { declarations: [{ property: 'display', value: 'contents' }] },
  'list-item': { declarations: [{ property: 'display', value: 'list-item' }] },

  'static': { declarations: [{ property: 'position', value: 'static' }] },
  'fixed': { declarations: [{ property: 'position', value: 'fixed' }] },
  'absolute': { declarations: [{ property: 'position', value: 'absolute' }] },
  'relative': { declarations: [{ property: 'position', value: 'relative' }] },
  'sticky': { declarations: [{ property: 'position', value: 'sticky' }] },

  'visible': { declarations: [{ property: 'visibility', value: 'visible' }] },
  'invisible': { declarations: [{ property: 'visibility', value: 'hidden' }] },
  'collapse': { declarations: [{ property: 'visibility', value: 'collapse' }] },

  'flex-row': { declarations: [{ property: 'flex-direction', value: 'row' }] },
  'flex-row-reverse': { declarations: [{ property: 'flex-direction', value: 'row-reverse' }] },
  'flex-col': { declarations: [{ property: 'flex-direction', value: 'column' }] },
  'flex-col-reverse': { declarations: [{ property: 'flex-direction', value: 'column-reverse' }] },
  'flex-wrap': { declarations: [{ property: 'flex-wrap', value: 'wrap' }] },
  'flex-nowrap': { declarations: [{ property: 'flex-wrap', value: 'nowrap' }] },
  'flex-wrap-reverse': { declarations: [{ property: 'flex-wrap', value: 'wrap-reverse' }] },

  'justify-start': { declarations: [{ property: 'justify-content', value: 'flex-start' }] },
  'justify-end': { declarations: [{ property: 'justify-content', value: 'flex-end' }] },
  'justify-center': { declarations: [{ property: 'justify-content', value: 'center' }] },
  'justify-between': { declarations: [{ property: 'justify-content', value: 'space-between' }] },
  'justify-around': { declarations: [{ property: 'justify-content', value: 'space-around' }] },
  'justify-evenly': { declarations: [{ property: 'justify-content', value: 'space-evenly' }] },

  'items-start': { declarations: [{ property: 'align-items', value: 'flex-start' }] },
  'items-end': { declarations: [{ property: 'align-items', value: 'flex-end' }] },
  'items-center': { declarations: [{ property: 'align-items', value: 'center' }] },
  'items-baseline': { declarations: [{ property: 'align-items', value: 'baseline' }] },
  'items-stretch': { declarations: [{ property: 'align-items', value: 'stretch' }] },

  'self-auto': { declarations: [{ property: 'align-self', value: 'auto' }] },
  'self-start': { declarations: [{ property: 'align-self', value: 'flex-start' }] },
  'self-end': { declarations: [{ property: 'align-self', value: 'flex-end' }] },
  'self-center': { declarations: [{ property: 'align-self', value: 'center' }] },
  'self-stretch': { declarations: [{ property: 'align-self', value: 'stretch' }] },

  'text-left': { declarations: [{ property: 'text-align', value: 'left' }] },
  'text-center': { declarations: [{ property: 'text-align', value: 'center' }] },
  'text-right': { declarations: [{ property: 'text-align', value: 'right' }] },
  'text-justify': { declarations: [{ property: 'text-align', value: 'justify' }] },

  'uppercase': { declarations: [{ property: 'text-transform', value: 'uppercase' }] },
  'lowercase': { declarations: [{ property: 'text-transform', value: 'lowercase' }] },
  'capitalize': { declarations: [{ property: 'text-transform', value: 'capitalize' }] },
  'normal-case': { declarations: [{ property: 'text-transform', value: 'none' }] },

  'underline': { declarations: [{ property: 'text-decoration-line', value: 'underline' }] },
  'overline': { declarations: [{ property: 'text-decoration-line', value: 'overline' }] },
  'line-through': { declarations: [{ property: 'text-decoration-line', value: 'line-through' }] },
  'no-underline': { declarations: [{ property: 'text-decoration-line', value: 'none' }] },

  'truncate': {
    declarations: [
      { property: 'overflow', value: 'hidden' },
      { property: 'text-overflow', value: 'ellipsis' },
      { property: 'white-space', value: 'nowrap' },
    ],
  },

  'overflow-auto': { declarations: [{ property: 'overflow', value: 'auto' }] },
  'overflow-hidden': { declarations: [{ property: 'overflow', value: 'hidden' }] },
  'overflow-visible': { declarations: [{ property: 'overflow', value: 'visible' }] },
  'overflow-scroll': { declarations: [{ property: 'overflow', value: 'scroll' }] },

  'box-border': { declarations: [{ property: 'box-sizing', value: 'border-box' }] },
  'box-content': { declarations: [{ property: 'box-sizing', value: 'content-box' }] },

  'cursor-pointer': { declarations: [{ property: 'cursor', value: 'pointer' }] },
  'cursor-default': { declarations: [{ property: 'cursor', value: 'default' }] },
  'cursor-not-allowed': { declarations: [{ property: 'cursor', value: 'not-allowed' }] },

  'resize': { declarations: [{ property: 'resize', value: 'both' }] },
  'resize-none': { declarations: [{ property: 'resize', value: 'none' }] },
  'resize-y': { declarations: [{ property: 'resize', value: 'vertical' }] },
  'resize-x': { declarations: [{ property: 'resize', value: 'horizontal' }] },

  'select-none': { declarations: [{ property: 'user-select', value: 'none' }] },
  'select-text': { declarations: [{ property: 'user-select', value: 'text' }] },
  'select-all': { declarations: [{ property: 'user-select', value: 'all' }] },
  'select-auto': { declarations: [{ property: 'user-select', value: 'auto' }] },

  'sr-only': {
    declarations: [
      { property: 'position', value: 'absolute' },
      { property: 'width', value: '1px' },
      { property: 'height', value: '1px' },
      { property: 'padding', value: '0' },
      { property: 'margin', value: '-1px' },
      { property: 'overflow', value: 'hidden' },
      { property: 'clip', value: 'rect(0,0,0,0)' },
      { property: 'white-space', value: 'nowrap' },
      { property: 'border-width', value: '0' },
    ],
  },

  'whitespace-normal': { declarations: [{ property: 'white-space', value: 'normal' }] },
  'whitespace-nowrap': { declarations: [{ property: 'white-space', value: 'nowrap' }] },
  'whitespace-pre': { declarations: [{ property: 'white-space', value: 'pre' }] },
  'whitespace-pre-line': { declarations: [{ property: 'white-space', value: 'pre-line' }] },
  'whitespace-pre-wrap': { declarations: [{ property: 'white-space', value: 'pre-wrap' }] },
  'whitespace-break-spaces': { declarations: [{ property: 'white-space', value: 'break-spaces' }] },

  'break-normal': { declarations: [{ property: 'overflow-wrap', value: 'normal' }, { property: 'word-break', value: 'normal' }] },
  'break-words': { declarations: [{ property: 'overflow-wrap', value: 'break-word' }] },
  'break-all': { declarations: [{ property: 'word-break', value: 'break-all' }] },
  'break-keep': { declarations: [{ property: 'word-break', value: 'keep-all' }] },
};

function expandStatic(
  utility: string,
  filePath: string,
  line: number,
  mechanism: StyleMechanism,
  variantContext: string | null,
): NormalizedDeclaration[] | null {
  const staticDef = STATIC_UTILITIES[utility];
  if (!staticDef) return null;

  return staticDef.declarations.map((d) => ({
    property: d.property,
    rawValue: d.value,
    normalizedValue: normalizeValue(d.value, d.property),
    mechanism,
    filePath,
    line,
    context: null,
    variantContext,
    tokenRef: null,
  }));
}

// ---------------------------------------------------------------------------
// Internal: Value resolution
// ---------------------------------------------------------------------------

function resolveColorValue(value: string, tokens: TailwindThemeTokens): string | null {
  // Direct match in color tokens
  if (tokens.colors[value]) return tokens.colors[value];

  // Try with 'transparent', 'current', 'inherit'
  if (value === 'transparent' || value === 'current' || value === 'inherit') {
    return value;
  }

  // Check if it's a hex/rgb value already in the class name
  // (this shouldn't happen with standard tailwind, but handle gracefully)
  if (value.startsWith('#') || value.startsWith('rgb')) {
    return value;
  }

  return null;
}

/**
 * The theme token a utility's value names, as the style-token rows name it
 * (`colors.cc-line`, `spacing.2`, `fontSize.sm`, `borderRadius.lg`): a scale
 * class is a reference to its theme token, never a raw value that bypasses it
 * or sits off its scale. Null for values that name no theme entry (keywords,
 * fractions, literal colors, own-scale numbers such as `z-10`).
 * @param mapping - The utility's mapping.
 * @param value - The value part of the class.
 * @param tokens - The theme.
 * @returns The token name, or null.
 */
function themeTokenRef(mapping: UtilityMapping, value: string, tokens: TailwindThemeTokens): string | null {
  const property = mapping.property;
  if (mapping.colorValue) return tokens.colors[value] ? `colors.${value}` : null;
  if (property === 'font-size') return tokens.fontSize[value] ? `fontSize.${value}` : null;
  if (property.endsWith('radius')) return tokens.borderRadius[value] || ROUNDED_SCALE[value] !== undefined ? `borderRadius.${value}` : null;
  if (OWN_VALUE_SCALES[property]) return null;
  return tokens.spacing[value] || INTEGER.test(value) ? `spacing.${value}` : null;
}

/** Sizing keywords and the CSS values Tailwind writes for them; `screen` is 100vh on vertical properties. */
const SIZE_KEYWORDS: Record<string, string> = {
  auto: 'auto', full: '100%', screen: '100vw', min: 'min-content', max: 'max-content', fit: 'fit-content', none: 'none',
};

/** A bare non-negative integer, as the value of `z-10` or `border-2`. */
const INTEGER = /^\d+$/;

/** The value of a whole-number utility, or a named keyword. */
function integerOr(keywords: Record<string, string>): (value: string) => string | null {
  return (value) => (INTEGER.test(value) ? value : keywords[value] ?? null);
}

/** The value of a whole-number utility with a unit appended (`border-2` → `2px`). */
function integerWith(unit: string): (value: string) => string | null {
  return (value) => (INTEGER.test(value) ? `${value}${unit}` : null);
}

/**
 * Properties with their own value scale in Tailwind's utility reference: the
 * number in the class is not a spacing unit. Keywords not listed resolve to
 * nothing.
 */
const OWN_VALUE_SCALES: Record<string, (value: string) => string | null> = {
  'border-width': integerWith('px'),
  'border-top-width': integerWith('px'),
  'border-right-width': integerWith('px'),
  'border-bottom-width': integerWith('px'),
  'border-left-width': integerWith('px'),
  flex: (value) => (INTEGER.test(value) ? `${value} 1 0%` : ({ auto: '1 1 auto', initial: '0 1 auto', none: 'none' } as Record<string, string>)[value] ?? null),
  'flex-grow': integerOr({}),
  'flex-shrink': integerOr({}),
  'z-index': integerOr({ auto: 'auto' }),
  order: integerOr({ first: '-9999', last: '9999', none: '0' }),
  opacity: integerWith('%'),
  'transition-duration': integerWith('ms'),
  'transition-delay': integerWith('ms'),
  'grid-column': (value) => (INTEGER.test(value) ? `span ${value} / span ${value}` : value === 'full' ? '1 / -1' : null),
  scale: integerWith('%'),
  rotate: integerWith('deg'),
};

function resolveSpacingValue(value: string, tokens: TailwindThemeTokens, property?: string): string | null {
  // A utility resolves against the scale its own property uses, or resolves to
  // nothing — it must never fall through the spacing → fontSize → borderRadius
  // chain and report a value that appears nowhere in the source for that
  // property (e.g. shadow-md → calc(var(--radius) - 2px) as a box-shadow, or
  // rounded-md borrowing the fontSize "md"). Each non-spacing property
  // dispatches to its own scale here; only spacing-scale properties fall through
  // to the generic block below.
  switch (property) {
    case 'font-size':
      return tokens.fontSize[value] ?? null;
    case 'border-radius':
    case 'border-top-left-radius':
    case 'border-top-right-radius':
    case 'border-bottom-right-radius':
    case 'border-bottom-left-radius':
      return tokens.borderRadius[value] ?? null;
    // Properties with no dedicated token scale (boxShadow, lineHeight,
    // letterSpacing, and fontFamily are absent from TailwindThemeTokens):
    // resolve to nothing rather than a value borrowed from an unrelated scale.
    case 'box-shadow':
    case 'line-height':
    case 'letter-spacing':
    case 'font-family':
      return null;
    default:
      break;
  }

  // Properties whose numbers are not spacing units, valued as Tailwind's
  // utility reference documents them (`border-2` is 2px, `flex-1` is
  // `flex: 1 1 0%`, `z-10` is 10). Without these they reached the spacing block
  // below and `border-2` became 8px, `flex-1` 4px.
  const own = OWN_VALUE_SCALES[property ?? ''];
  if (own) return own(value);

  // Spacing-scale properties (margin/padding/gap/width/height/inset/…).
  if (tokens.spacing[value]) return tokens.spacing[value];

  // Try as a raw px value (used by arbitrary spacing in non-arbitrary classes)
  if (/^\d+$/.test(value)) {
    const num = parseFloat(value);
    return `${num * 4}px`; // Default Tailwind: 1 unit = 4px
  }

  // Sizing keywords, as the CSS Tailwind writes for them (`w-full` → 100%).
  const keyword = SIZE_KEYWORDS[value];
  if (keyword) return value === 'screen' && /height|top|bottom/.test(property ?? '') ? '100vh' : keyword;

  return null;
}

// ---------------------------------------------------------------------------
// Internal: Utility prefix matching
// ---------------------------------------------------------------------------

/** Whether `utility` carries a value after `prefix`: `p` matches `p-2` but not
 *  `place-items-center`; a key ending in `-` (`border-`) matches what follows it. */
function prefixMatches(utility: string, prefix: string): boolean {
  if (utility === prefix || !utility.startsWith(prefix)) return false;
  return prefix.endsWith('-') || utility[prefix.length] === '-';
}

function findMapping(utility: string): UtilityMapping | null {
  if (UTILITY_MAP[utility]) return UTILITY_MAP[utility];
  const [key] = matchingKeys(utility);
  return key ? UTILITY_MAP[key] : null;
}

/** The keys `utility` starts with (a value following each), longest first. */
function matchingKeys(utility: string): string[] {
  return Object.keys(UTILITY_MAP)
    .sort((a, b) => b.length - a.length)
    .filter((prefix) => prefixMatches(utility, prefix));
}

// ---------------------------------------------------------------------------
// Utility: Check if a class might be a Tailwind utility
// ---------------------------------------------------------------------------

/**
 * Heuristic check: does this class name look like a Tailwind utility?
 * Used to skip non-utility class names without attempting expansion.
 * @param className - The class name to test.
 * @returns True when the class looks like a Tailwind utility.
 */
export function looksLikeTailwind(className: string): boolean {
  const trimmed = className.trim();
  if (!trimmed || trimmed.length < 2) return false;

  // Must start with a letter or group/peer
  if (!/^[a-z]/.test(trimmed)) return false;

  // Common Tailwind patterns:
  // - Contains a dash (most utilities)
  // - Starts with known utility prefixes
  // - Known static utility
  if (STATIC_UTILITIES[trimmed]) return true;
  if (findMapping(trimmed)) return true;

  return false;
}
