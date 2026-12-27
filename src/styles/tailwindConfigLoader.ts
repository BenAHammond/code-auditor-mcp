/**
 * Tailwind config loader — Spec 10.
 *
 * Loads a project's Tailwind configuration to resolve design tokens
 * (colors, spacing, font sizes, etc.) for utility expansion.
 *
 * Three-tier resolution:
 *   1. Tailwind v3 JS config (tailwind.config.js / tailwind.config.ts)
 *   2. Tailwind v4 CSS config (@theme blocks in CSS files)
 *   3. Bundled default design tokens (Tailwind v4 defaults)
 *
 * Falls back gracefully — no config means we use defaults only.
 */

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { runGit } from '../git.js';
import type { StyleToken, TailwindThemeTokens } from '../facts/styles.js';
import type { CoverageDiagnostic } from '../types.js';
import { readStaticModuleExport } from '../languages/staticModuleExport.js';
import { BUILT_IN_TAILWIND_TOKENS } from '../config/defaults.js';


// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------


/** Config file discovery result. */
export interface TailwindConfigResult {
  tokens: TailwindThemeTokens;
  /** How the config was resolved. */
  source: 'v3-js' | 'v4-css' | 'defaults' | 'none';
  configPath: string | null;
  /** When a v3 JS config exists but could not be read statically (Spec 61 R3.3),
   *  a `cannot-fire` coverage diagnostic naming the file and the reason. */
  diagnostic?: CoverageDiagnostic;
}

// ---------------------------------------------------------------------------
// Tailwind v4 Default Design Tokens
// ---------------------------------------------------------------------------

/**
 * Bundled Tailwind v4 default design tokens.
 * This is a simplified subset covering the most-used values.
 * Full Tailwind v4 theme is massive; we cover the common scales.
 */
const DEFAULT_TOKENS: TailwindThemeTokens = {
  colors: defaultColorScale(),
  spacing: defaultSpacingScale(),
  fontSize: defaultFontSizeScale(),
  borderRadius: defaultBorderRadiusScale(),
};

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Load Tailwind config tokens from a project root.
 * Returns default tokens if no config is found — this is always graceful.
 *
 * Memoized per projectRoot: theme config is project-global and immutable for
 * the lifetime of a process, and the style index sync calls this once per
 * file batch. The long-running MCP server would otherwise re-walk the whole
 * tree (including any gitignored corpus) on every sync.
 */
const configCache = new Map<string, TailwindConfigResult>();

/**
 * Load the project's Tailwind config tokens, falling back to bundled defaults
 * when no config is present.
 *
 * @param projectRoot The project root to load the config from.
 * @returns The resolved Tailwind config result.
 */
export function loadTailwindConfig(projectRoot: string): TailwindConfigResult {
  const cached = configCache.get(projectRoot);
  if (cached) return cached;

  // Tier 1: Tailwind v3 JS config
  const { result: v3Result, diagnostic: v3Diagnostic } = tryLoadV3Config(projectRoot);
  if (v3Result) {
    configCache.set(projectRoot, v3Result);
    return v3Result;
  }

  // Tier 2: Tailwind v4 CSS config
  const v4Result = tryLoadV4Config(projectRoot);
  if (v4Result) {
    const result = v3Diagnostic ? { ...v4Result, diagnostic: v3Diagnostic } : v4Result;
    configCache.set(projectRoot, result);
    return result;
  }

  // Tier 3: Bundled defaults
  const fallback = {
    tokens: { ...DEFAULT_TOKENS },
    source: 'defaults',
    configPath: null,
    ...(v3Diagnostic ? { diagnostic: v3Diagnostic } : {}),
  } satisfies TailwindConfigResult;
  configCache.set(projectRoot, fallback);
  return fallback;
}

/**
 * Get the tokens as StyleToken[] for storage in the style index.
 * @param result The loaded Tailwind config result.
 * @param projectRoot The project root (for the token file path).
 * @returns The tokens as StyleToken[] for storage.
 */
export function tokensToStyleTokens(
  result: TailwindConfigResult,
): StyleToken[] {
  const tokens: StyleToken[] = [];
  const configPath = result.configPath ?? BUILT_IN_TAILWIND_TOKENS;

  for (const [name, value] of Object.entries(result.tokens.colors)) {
    tokens.push({
      name: `colors.${name}`,
      value,
      filePath: configPath,
      mechanism: 'tailwind-theme',
    });
  }

  for (const [name, value] of Object.entries(result.tokens.spacing)) {
    tokens.push({
      name: `spacing.${name}`,
      value,
      filePath: configPath,
      mechanism: 'tailwind-theme',
    });
  }

  for (const [name, value] of Object.entries(result.tokens.fontSize)) {
    tokens.push({
      name: `fontSize.${name}`,
      value,
      filePath: configPath,
      mechanism: 'tailwind-theme',
    });
  }

  for (const [name, value] of Object.entries(result.tokens.borderRadius)) {
    tokens.push({
      name: `borderRadius.${name}`,
      value,
      filePath: configPath,
      mechanism: 'tailwind-theme',
    });
  }

  return tokens;
}

// ---------------------------------------------------------------------------
// Tier 1: v3 JS config
// ---------------------------------------------------------------------------

function tryLoadV3Config(projectRoot: string): { result: TailwindConfigResult | null; diagnostic?: CoverageDiagnostic } {
  const candidates = [
    'tailwind.config.js',
    'tailwind.config.ts',
    'tailwind.config.cjs',
    'tailwind.config.mjs',
  ];

  for (const candidate of candidates) {
    const configPath = join(projectRoot, candidate);
    if (!existsSync(configPath)) continue;

    try {
      const { tokens, diagnostic } = loadV3ConfigFile(configPath);
      if (tokens) {
        return { result: { tokens, source: 'v3-js', configPath } };
      }
      if (diagnostic) {
        return { result: null, diagnostic };
      }
    } catch {
      // Silently fall through — config exists but can't be parsed
    }
  }

  return { result: null };
}

function loadV3ConfigFile(configPath: string): { tokens: TailwindThemeTokens | null; diagnostic?: CoverageDiagnostic } {
  let sourceText: string;
  try {
    sourceText = readFileSync(configPath, 'utf-8');
  } catch {
    return { tokens: null };
  }

  // Spec 61 R3.3 — read the config without executing it. A factory, a
  // computed key, an imported spread, etc. is unresolved and reported as a
  // `cannot-fire` diagnostic, never silently treated as "no config".
  const extracted = readStaticModuleExport(configPath, sourceText);
  if (!extracted.resolved) {
    return {
      tokens: null,
      diagnostic: {
        analyzerName: 'styles',
        kind: 'cannot-fire',
        message: `Tailwind config ${configPath} could not be read statically: ${extracted.reason}`,
        file: configPath,
        line: extracted.node?.line ?? 0,
        details: { reason: extracted.reason },
      },
    };
  }

  const config = extracted.value;
  if (!config || typeof config !== 'object' || Array.isArray(config)) return { tokens: null };

  const theme = (config as Record<string, unknown>).theme;
  if (!theme || typeof theme !== 'object' || Array.isArray(theme)) return { tokens: null };

  const t = theme as Record<string, unknown>;
  const extend = asRecord(t.extend);

  return {
    tokens: {
      colors: mergeThemeConfig(asRecord(t.colors), asRecord(extend.colors)),
      spacing: mergeThemeConfig(resolveSpacing(t.spacing), resolveSpacing(extend.spacing)),
      fontSize: mergeThemeConfig(asRecord(t.fontSize), asRecord(extend.fontSize)),
      borderRadius: mergeThemeConfig(asRecord(t.borderRadius), asRecord(extend.borderRadius)),
    },
  };
}

// ---------------------------------------------------------------------------
// Shared: find CSS files containing @theme directives
// ---------------------------------------------------------------------------

/**
 * Find the project's Tailwind v4 stylesheets: .css files with a Tailwind
 * directive (see {@link TAILWIND_V4_DIRECTIVE}). A stylesheet that imports
 * tailwindcss and its plugins with no @theme block is one of them: its plugin
 * imports decide which utilities exist.
 * Exported — also used by tailwindUtilityExpander.ts.
 *
 * Uses `git ls-files` when projectRoot is inside a git work tree, so the
 * walk respects .gitignore and does not descend into ignored corpora (e.g. a
 * checked-out validation corpus). This is the same exclusion the audit's own
 * file discovery applies, and it keeps the diff-scoped `changed` gate from
 * paying a full-tree walk per invocation. Falls back to a raw recursive walk
 * when git is unavailable (not a repository).
 * @param projectRoot The project root to search.
 * @returns The .css files containing a Tailwind v4 directive.
 */
export function findTailwindCssFiles(projectRoot: string): string[] {
  const gitCssFiles = listCssFilesViaGit(projectRoot);
  if (gitCssFiles !== null) {
    return gitCssFiles.filter(containsTailwindDirective);
  }
  return walkCssFiles(projectRoot).filter(containsTailwindDirective);
}

/** A Tailwind v4 CSS-first directive: `@theme`, `@import "tailwindcss"` (or a
 *  tailwindcss subpath), `@plugin`, `@utility` or `@custom-variant`. */
export const TAILWIND_V4_DIRECTIVE = /@theme\b|@import\s+(?:url\(\s*)?["']tailwindcss(?:\/[^"']*)?["']|@plugin\b|@utility\b|@custom-variant\b/;

function containsTailwindDirective(filePath: string): boolean {
  try {
    return TAILWIND_V4_DIRECTIVE.test(readFileSync(filePath, 'utf-8'));
  } catch {
    return false;
  }
}

/**
 * Enumerate .css files tracked by git (or untracked but not ignored) under
 * projectRoot. Returns null when git is unavailable or projectRoot is not
 * inside a git work tree, signalling the caller to fall back to a raw walk.
 */
function listCssFilesViaGit(projectRoot: string): string[] | null {
  try {
    const stdout = runGit(['ls-files', '--cached', '--others', '--exclude-standard', '--', '*.css'], { cwd: projectRoot });
    return stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((rel) => join(projectRoot, rel));
  } catch {
    return null;
  }
}

function walkCssFiles(projectRoot: string): string[] {
  const results: string[] = [];
  const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '.turbo', '__pycache__']);

  function walk(dir: string): void {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = join(dir, entry);
      let st;
      try {
        st = statSync(fullPath);
      } catch {
        continue;
      }

      if (st.isDirectory()) {
        if (!SKIP_DIRS.has(entry) && !entry.startsWith('.')) {
          walk(fullPath);
        }
      } else if (st.isFile() && extname(fullPath) === '.css') {
        results.push(fullPath);
      }
    }
  }

  walk(projectRoot);
  return results;
}

// ---------------------------------------------------------------------------
// Tier 2: v4 CSS config
// ---------------------------------------------------------------------------

function tryLoadV4Config(projectRoot: string): TailwindConfigResult | null {
  // Scan the project's Tailwind stylesheets for @theme blocks.
  // Replaces the old hardcoded Next.js-shaped candidate list — works for
  // any framework (Vite, Astro, Remix, plain Tailwind v4, etc.).
  const themeFiles = findTailwindCssFiles(projectRoot);

  for (const configPath of themeFiles) {
    try {
      const content = readFileSync(configPath, 'utf-8');
      const tokens = parseV4ThemeBlocks(content);
      // Only return if we actually found @theme directives
      if (tokens.colors.size > 0 || tokens.spacing.size > 0 ||
          tokens.fontSize.size > 0 || tokens.borderRadius.size > 0) {
        return {
          tokens: {
            colors: Object.fromEntries(tokens.colors),
            spacing: Object.fromEntries(tokens.spacing),
            fontSize: Object.fromEntries(tokens.fontSize),
            borderRadius: Object.fromEntries(tokens.borderRadius),
          },
          source: 'v4-css',
          configPath,
        };
      }
    } catch {
      // Silently continue
    }
  }

  return null;
}

interface V4ThemeTokens {
  colors: Map<string, string>;
  spacing: Map<string, string>;
  fontSize: Map<string, string>;
  borderRadius: Map<string, string>;
}

function parseV4ThemeBlocks(css: string): V4ThemeTokens {
  const tokens: V4ThemeTokens = {
    colors: new Map(),
    spacing: new Map(),
    fontSize: new Map(),
    borderRadius: new Map(),
  };

  // Match @theme { ... } blocks
  const themeRegex = /@theme(?:\s+\w+)?\s*\{([^}]*(?:\{[^}]*\}[^}]*)*)\}/g;
  let match: RegExpExecArray | null;

  while ((match = themeRegex.exec(css)) !== null) {
    const block = match[1];

    // Parse individual declarations: --key: value;
    const declRegex = /--([a-zA-Z0-9_-]+)\s*:\s*([^;]+);/g;
    let declMatch: RegExpExecArray | null;

    while ((declMatch = declRegex.exec(block)) !== null) {
      const name = declMatch[1].trim();
      const value = declMatch[2].trim();

      // Classify the token by naming convention
      if (name.startsWith('color-') || name === 'colors') {
        const colorName = name.startsWith('color-') ? name.slice(6) : name;
        tokens.colors.set(colorName, value);
      } else if (name.startsWith('spacing-') || name.endsWith('-spacing')) {
        const spaceName = name.startsWith('spacing-') ? name.slice(8) : name;
        tokens.spacing.set(spaceName, value);
      } else if (name.startsWith('font-size-') || name.endsWith('-font-size')) {
        const fontSizeName = name.startsWith('font-size-') ? name.slice(10) : name;
        tokens.fontSize.set(fontSizeName, value);
      } else if (name.startsWith('radius-') || name.endsWith('-radius')) {
        const radiusName = name.startsWith('radius-') ? name.slice(7) : name;
        tokens.borderRadius.set(radiusName, value);
      }
      // Many v4 themes use dotted notation: --color-blue-500, --spacing-4
      if (name.startsWith('color-')) {
        const colorName = name.slice(6);
        tokens.colors.set(colorName, value);
      }
    }

    // Re-parse: dotted notation like --color-blue-500, --color-red-400
    resetLastIndex(declRegex);
    while ((declMatch = declRegex.exec(block)) !== null) {
      const name = declMatch[1].trim();
      const value = declMatch[2].trim();
      if (name.startsWith('color-')) {
        const colorName = name.slice(6);
        if (!tokens.colors.has(colorName)) {
          tokens.colors.set(colorName, value);
        }
      }
    }
  }

  return tokens;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function mergeThemeConfig(
  base: Record<string, unknown>,
  extend: Record<string, unknown>,
): Record<string, string> {
  return { ...flattenThemeSection(base, '.'), ...flattenThemeSection(extend, '.') };
}

/**
 * Flatten a Tailwind theme section: nested objects (colors: { blue: { 500:
 * '#...' } }) become joined keys, `DEFAULT` names its parent, a v3 array
 * (fontSize: ['1.875rem', { lineHeight }]) is its first string, and a function
 * is called. The one reading of a theme section: class generation joins keys
 * with '-' (`blue-500`, as Tailwind names classes), token rows with '.'
 * (`colors.blue.500`).
 * @param obj The theme section object to flatten.
 * @param separator What joins nested keys: '-' (class names) or '.' (token names).
 * @returns The flattened key → value map.
 */
export function flattenThemeSection(
  obj: Record<string, unknown>,
  separator: '-' | '.' = '-',
): Record<string, string> {
  const result: Record<string, string> = {};

  function walk(prefix: string, value: unknown): void {
    if (typeof value === 'string') {
      result[prefix] = value;
    } else if (Array.isArray(value)) {
      // Tailwind v3 array-valued theme keys (fontSize: '3xl': ['1.875rem',
      // { lineHeight: '2.25rem' }]). The first string element is the size;
      // trailing line-height objects are not class tokens. Without this branch
      // the array falls through to the object walk and iterates numeric
      // indices, producing garbage keys like "3xl-0-lineHeight".
      const size = value.find((v): v is string => typeof v === 'string');
      if (size !== undefined) result[prefix] = size;
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        if (key === 'DEFAULT') {
          // DEFAULT key means the prefix itself is the value
          walk(prefix, val);
        } else {
          const sep = prefix ? separator : '';
          walk(`${prefix}${sep}${key}`, val);
        }
      }
    } else if (typeof value === 'number') {
      result[prefix] = String(value);
    } else if (typeof value === 'function') {
      // Some v3 theme values are functions (e.g. spacing)
      try {
        const fnResult = (value as () => unknown)();
        walk(prefix, fnResult);
      } catch {
        // Skip uninvocable functions
      }
    }
  }

  for (const [key, val] of Object.entries(obj)) {
    walk(key, val);
  }

  return result;
}

function resolveSpacing(spacing: unknown): Record<string, unknown> {
  return asRecord(spacing);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function resetLastIndex(regex: RegExp): void {
  regex.lastIndex = 0;
}

// ---------------------------------------------------------------------------
// Bundled Defaults
// ---------------------------------------------------------------------------

function defaultColorScale(): Record<string, string> {
  // Tailwind v4 default color palette (subset — core grays + popular hues)
  return {
    'white': '#ffffff',
    'black': '#000000',
    'transparent': 'transparent',
    'current': 'currentColor',
    // Slate
    'slate.50': '#f8fafc', 'slate.100': '#f1f5f9', 'slate.200': '#e2e8f0',
    'slate.300': '#cbd5e1', 'slate.400': '#94a3b8', 'slate.500': '#64748b',
    'slate.600': '#475569', 'slate.700': '#334155', 'slate.800': '#1e293b',
    'slate.900': '#0f172a', 'slate.950': '#020617',
    // Gray
    'gray.50': '#f9fafb', 'gray.100': '#f3f4f6', 'gray.200': '#e5e7eb',
    'gray.300': '#d1d5db', 'gray.400': '#9ca3af', 'gray.500': '#6b7280',
    'gray.600': '#4b5563', 'gray.700': '#374151', 'gray.800': '#1f2937',
    'gray.900': '#111827', 'gray.950': '#030712',
    // Red
    'red.50': '#fef2f2', 'red.100': '#fee2e2', 'red.200': '#fecaca',
    'red.300': '#fca5a5', 'red.400': '#f87171', 'red.500': '#ef4444',
    'red.600': '#dc2626', 'red.700': '#b91c1c', 'red.800': '#991b1b',
    'red.900': '#7f1d1d', 'red.950': '#450a0a',
    // Blue
    'blue.50': '#eff6ff', 'blue.100': '#dbeafe', 'blue.200': '#bfdbfe',
    'blue.300': '#93c5fd', 'blue.400': '#60a5fa', 'blue.500': '#3b82f6',
    'blue.600': '#2563eb', 'blue.700': '#1d4ed8', 'blue.800': '#1e40af',
    'blue.900': '#1e3a8a', 'blue.950': '#172554',
    // Green
    'green.50': '#f0fdf4', 'green.100': '#dcfce7', 'green.200': '#bbf7d0',
    'green.300': '#86efac', 'green.400': '#4ade80', 'green.500': '#22c55e',
    'green.600': '#16a34a', 'green.700': '#15803d', 'green.800': '#166534',
    'green.900': '#14532d', 'green.950': '#052e16',
    // Yellow
    'yellow.50': '#fefce8', 'yellow.100': '#fef9c3', 'yellow.200': '#fef08a',
    'yellow.300': '#fde047', 'yellow.400': '#facc15', 'yellow.500': '#eab308',
    'yellow.600': '#ca8a04', 'yellow.700': '#a16207', 'yellow.800': '#854d0e',
    'yellow.900': '#713f12', 'yellow.950': '#422006',
    // Indigo
    'indigo.50': '#eef2ff', 'indigo.100': '#e0e7ff', 'indigo.200': '#c7d2fe',
    'indigo.300': '#a5b4fc', 'indigo.400': '#818cf8', 'indigo.500': '#6366f1',
    'indigo.600': '#4f46e5', 'indigo.700': '#4338ca', 'indigo.800': '#3730a3',
    'indigo.900': '#312e81', 'indigo.950': '#1e1b4b',
  };
}

function defaultSpacingScale(): Record<string, string> {
  // Tailwind spacing scale (px values)
  return {
    '0': '0px', 'px': '1px', '0.5': '2px',
    '1': '4px', '2': '8px', '3': '12px', '4': '16px',
    '5': '20px', '6': '24px', '7': '28px', '8': '32px',
    '9': '36px', '10': '40px', '11': '44px', '12': '48px',
    '14': '56px', '16': '64px', '20': '80px', '24': '96px',
    '28': '112px', '32': '128px', '36': '144px', '40': '160px',
    '44': '176px', '48': '192px', '52': '208px', '56': '224px',
    '60': '240px', '64': '256px', '72': '288px', '80': '320px',
    '96': '384px',
  };
}

function defaultFontSizeScale(): Record<string, string> {
  return {
    'xs': '12px', 'sm': '14px', 'base': '16px',
    'lg': '18px', 'xl': '20px', '2xl': '24px',
    '3xl': '30px', '4xl': '36px', '5xl': '48px',
    '6xl': '60px', '7xl': '72px', '8xl': '96px', '9xl': '128px',
  };
}

function defaultBorderRadiusScale(): Record<string, string> {
  return {
    'none': '0px', 'sm': '2px', '': '4px', 'DEFAULT': '4px',
    'md': '6px', 'lg': '8px', 'xl': '12px', '2xl': '16px',
    '3xl': '24px', 'full': '9999px',
  };
}
