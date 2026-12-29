/**
 * Plain facts about styles: normalized declarations, design tokens, and class usages read from CSS, markup and CSS-in-JS.
 */

/**
 * A single style declaration extracted from any mechanism, normalized for
 * cross-mechanism comparison. This is the fundamental unit of the style index.
 */
export interface NormalizedDeclaration {
  /** CSS property name (e.g. "margin-top", "color"). Always a longhand. */
  property: string;

  /** The raw value as written in source (e.g. "rgb(30,35,40)"). */
  rawValue: string;

  /** Normalized value for comparison; null for computed/unresolvable values. */
  normalizedValue: NormalizedValue | null;

  /** The mechanism that produced this declaration. */
  mechanism: StyleMechanism;

  /** File path (project-relative). */
  filePath: string;

  /** 1-indexed line number. */
  line: number;

  /** 1-indexed column of the value in source, when the extractor knows it (a class token in a className). */
  column?: number;

  /**
   * The enclosing context:
   * - CSS/SCSS: the selector (e.g. ".card .header")
   * - Tailwind: the parent element identity
   * - Inline / CSS-in-JS: the component/function name
   */
  context: string | null;

  /**
   * The variant / responsive / state context:
   * - CSS/SCSS: enclosing at-rule (@media, @supports)
   * - Tailwind: variant prefix (hover:, sm:, dark:)
   */
  variantContext: string | null;

  /**
   * Reference to a design token, if this value came from one:
   * - CSS custom property: "--color-primary"
   * - Tailwind theme token: "colors.blue.500"
   * null when the value is a raw literal.
   */
  tokenRef: string | null;

  /** The Tailwind class it was expanded from, as written (`hover:rounded-[14px]`, `text-brand`). */
  sourceClass?: string;
}

/**
 * A design token defined in a stylesheet (a CSS custom property or a Tailwind
 * theme value), with its value, defining file and usage counts. Produced by
 * the CSS token extractors and read by the style analyzers.
 */
export interface StyleToken {
  name: string;
  value: string;
  filePath: string;
  /** The mechanism that defined the token ('css-custom-property' | 'tailwind-theme'). */
  mechanism: 'css-custom-property' | 'tailwind-theme';
  /** Defined under a theme or condition (`.dark`, `[data-theme=…]`,
   *  `@media (prefers-color-scheme: …)`), not on `:root` / `html` / `@theme`:
   *  a per-theme state of the token, not its value. */
  themeOverride?: boolean;
  usageCount?: number;
  bypassCount?: number;
}

/**
 * One place a CSS class name is used in markup (`className` in JSX or `class`
 * in HTML/Vue), with whether its value was too dynamic to resolve. Produced by
 * the class-usage extractor.
 */
export interface StyleClassUsage {
  className: string;
  filePath: string;
  line: number;
  /** 'className' for JSX, 'class' for plain HTML/Vue. */
  mechanism: 'className' | 'class';
  /** True when the class value is dynamic (template literal, clsx call) and can't be fully resolved. */
  unresolvable: boolean;
}

/**
 * A style value parsed into a comparable form: a color, a length, or a literal
 * kept as text. Lets the style analyzers compare raw values across
 * stylesheets.
 */
export type NormalizedValue = NormalizedColor | NormalizedLength | NormalizedLiteral;

/**
 * The mechanism through which a style declaration was applied.
 * - `css` / `scss` — traditional stylesheets
 * - `tailwind` — Tailwind utility classes
 * - `inline` — JSX style={{...}} objects
 * - `css-in-js` — styled-components / emotion tagged templates
 * - `design-token` — CSS custom properties defined as design tokens
 */
export type StyleMechanism = 'css' | 'scss' | 'tailwind' | 'inline' | 'css-in-js' | 'design-token';

/** A color value, always stored as 6-char lowercase hex + alpha. */
export interface NormalizedColor {
  type: 'color';
  hex: string;   // 6-char lowercase, e.g. "1e2328"
  alpha: number;  // 0–1
}

/** A length value, parsed into numeric value + unit. px where possible. */
export interface NormalizedLength {
  type: 'length';
  value: number;
  unit: string;   // "px", "rem", "em", "%", "vh", "vw", etc.
}

/** A literal value that is neither color nor length (e.g. "flex", "hidden"). */
export interface NormalizedLiteral {
  type: 'literal';
  value: string;
}

/**
 * The per-file `style-declarations` fact — the serializable projection of the
 * three arrays the styles pipeline extracts from one CSS/SCSS file: normalized
 * declarations, design tokens (custom properties), and class usage. The
 * styles rules read all three, and the style index is written from them, so a single flat declaration
 * list was never the right shape. Each element carries its own `filePath`, so
 * the corpus-wide fact is the concatenation of per-file fragments and the
 * rules flatten the three sub-arrays. The element shapes are object-literal
 * `type` aliases (not the `NormalizedDeclaration`/`StyleToken`/
 * `StyleClassUsage` interfaces they project) so §4's `Serializable` arm holds.
 */
export type StyleDeclarationsFile = {
  declarations: ReadonlyArray<StylesDeclaration>;
  tokens: ReadonlyArray<StylesToken>;
  classUsage: ReadonlyArray<StylesClassUsage>;
  /** Parser-harvested defined classes (`.foo` selectors) from a file's embedded
   *  CSS that has no CSS AST of its own: a markup file's `<style>` blocks
   *  (`harvestMarkupStyleClasses`) or a TS/JS file's CSS-in-JS template bodies
   *  (`harvestCssInJsStyleClasses`). Each producer parses the readable body with
   *  the CSS parser and stores the result here; the `defined-classes` corpus
   *  producer reads this field for markup and TS/JS source instead of scanning the
   *  regex `context`. CSS/SCSS producers carry their definitions in `classUsage`
   *  (the parser walk) and contribute `[]`. */
  definedClasses: ReadonlyArray<DefinedClassesFact>;
  /** Content-level `<style lang="…">` unread reasons, collected by the markup
   *  producer (`extractStylesMarkup`) during its own `extractDeclarations` pass.
   *  The `unread-style-sources` corpus producer flattens these, so no markup
   *  file is parsed twice. CSS and TS/JS source
   *  producers have no content-level reason, so they contribute `[]`. */
  unreadSources: ReadonlyArray<UnreadStyleSourceFact>;
  /** The directory of the nearest project manifest above the file
   *  (package.json, Gemfile, go.mod, pyproject.toml, Cargo.toml; null when
   *  none): a declared scale governs the stylesheets of its own project. */
  projectRoot?: string | null;
};

/** A normalized style declaration, as the CSS/SCSS extractor emits it. */
export type StylesDeclaration = {
  property: string;
  rawValue: string;
  /** Normalized value for cross-mechanism comparison; null when unresolvable. */
  normalizedValue: StylesNormalizedValue | null;
  mechanism: string;
  filePath: string;
  line: number;
  /** 1-indexed column of the value, when known. */
  column?: number;
  context: string | null;
  variantContext: string | null;
  tokenRef: string | null;
  /** The Tailwind class it was expanded from, as written (variants included). */
  sourceClass?: string;
};

/** A design token (CSS custom property) defined in a stylesheet. */
export type StylesToken = {
  name: string;
  value: string;
  filePath: string;
  mechanism: 'css-custom-property' | 'tailwind-theme';
  /** See {@link StyleToken.themeOverride}. */
  themeOverride?: boolean;
  usageCount?: number;
  bypassCount?: number;
};

/** One class name used in a stylesheet (a `.foo` selector occurrence). */
export type StylesClassUsage = {
  className: string;
  filePath: string;
  line: number;
  mechanism: 'className' | 'class';
  unresolvable: boolean;
};

/** One defined CSS class (a `.foo` selector), with its defining file. The
 *  corpus fact is the full `style_defined_classes` catalog — the
 *  `styles/undefined-class` rule resolves candidate class names against it
 *  (membership lookup) and near-miss-suggests against it (Levenshtein ≤2), both
 *  in memory rather than through batched `IN (...)` index lookups. */
export type DefinedClassesFact = {
  className: string;
  filePath: string;
};

/** One stylesheet source the style indexer could not read (Spec 45 R5). The
 *  `styles/undefined-class` rule carries the full list as
 *  `details.incompleteDefinitions` so "undefined" reads as "not defined in any
 *  *read* stylesheet" rather than a definitive assertion. The walk-level reasons
 *  (unsupported dialect, read failure, unknown extension) are produced by the
 *  traverse phase's own read/dialect walk (`runPhaseModel`); the content-level
 *  `<style lang="…">` reason is collected by the markup `style-declarations`
 *  producer (`extractStylesMarkup`) during its `extractDeclarations` pass and
 *  flattened by the `unread-style-sources` corpus producer — the two are merged
 *  in `buildFacts`. */
export type UnreadStyleSourceFact = {
  filePath: string;
  reason: string;
};

/** The normalized-value union: a color (hex+alpha), a length, or a literal. */
export type StylesNormalizedValue =
  | { type: 'color'; hex: string; alpha: number }
  | { type: 'length'; value: number; unit: string }
  | { type: 'literal'; value: string };

/** Raw tailwind theme tokens extracted from config. */
export interface TailwindThemeTokens {
  colors: Record<string, string>;
  spacing: Record<string, string>;
  fontSize: Record<string, string>;
  borderRadius: Record<string, string>;
}

/**
 * A stylesheet source the indexer could not read. When any exist, the
 * `styles/undefined-class` detector still fires, but each finding carries this
 * list as context so "undefined" reads as "not defined in any *read* stylesheet"
 * rather than a definitive whole-project assertion.
 */
export interface UnreadStyleSource {
  /** File path (project-relative or absolute, as recorded). */
  filePath: string;
  /** Why the stylesheet could not be read (e.g. "read failed: <msg>", "unsupported dialect: sass"). */
  reason: string;
}

/**
 * The single source of truth for the defined-class catalog (Spec 45) — the set
 * of `.foo` class selectors a stylesheet *defines*, which `styles/undefined-class`
 * resolves candidate class usages against.
 *
 * Every writer of the catalog used to scrape class names out of a declaration's
 * selector `context` with the regex `/\.([a-zA-Z0-9_-]+)/g`. That form is wrong
 * twice: it admits a keyframe percentage like `15.8%` (the `.` before `8` is a
 * decimal point, not a class selector), and it cannot tell a style-rule selector
 * from a keyframe selector. The CSS path already harvests class selectors
 * structurally — `extractClassUsageFromCSSAst` walks `class_name` nodes under
 * `class_selector`, so keyframes (whose selectors are `from`/`to`/percentages,
 * per the CSS grammar) never appear. Every live catalog writer now uses the
 * parser harvest: CSS/SCSS read the parser walk (`classUsage`); markup parses
 * each embedded `<style>` block body with the CSS parser
 * (`harvestMarkupStyleClasses`); TS/JS source parses each CSS-in-JS template
 * body with the same parser (`harvestCssInJsStyleClasses`). No live path scans
 * the selector `context` anymore. The `@keyframes` at-rule discriminant
 * (`isKeyframeVariant`) survives only on the migration-backfill path, which
 * replays legacy `style_declarations` rows whose `variant_context` carried the
 * at-rule — see that function's doc.
 */

/**
 * A CSS class name that a stylesheet (or CSS-in-JS block) defines, with the
 * file that defines it. Used to tell which class names in markup have a
 * definition.
 */
export interface DefinedClassRef {
  className: string;
  filePath: string;
}

/** What the project's Tailwind setup answered about the class names no read
 *  stylesheet defines — undefined-class's prepared data (plain JSON). */
export interface TailwindClassVerdicts {
  /** The setup was found but could not be loaded. */
  readonly configFailed: boolean;
  /** Why it could not be loaded, when it failed. */
  readonly configFailureReason: string | null;
  /** The project has a Tailwind setup. */
  readonly hasTailwindConfig: boolean;
  /** The setup's config file, when there is one. */
  readonly tailwindConfigPath: string | null;
  /** Each asked class name: its resolution and the name without variant prefixes. */
  readonly byClass: Record<string, UtilityClassResolution & { stripped: string }>;
}

/**
 * Result of resolving a Tailwind utility class against the validation pipeline.
 */
export interface UtilityClassResolution {
  /** Is this a known/valid utility class? */
  valid: boolean;
  /**
   * Which tier resolved it:
   *   'probe' — validated by compile-probe (v4) or config generation (v3)
   *   'arbitrary-value' — matches `prefix-[...]` grammar
   *   'none' — no match found
   */
  tier: 'probe' | 'arbitrary-value' | 'none';
}

