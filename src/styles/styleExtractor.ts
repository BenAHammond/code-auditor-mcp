/**
 * Style declaration extractor — Spec 10.
 *
 * Extracts normalized declarations from style mechanisms:
 *   1. SCSS files — regex-based rule set extraction (CSS handled by cssAstExtractor.ts)
 *   2. Tailwind — className/class attributes in JSX/HTML
 *   3. Inline styles — style={{...}} object expressions
 *   4. CSS-in-JS — styled-components / emotion tagged templates
 *   5. Design tokens — CSS custom property definitions
 *
 * Single entry point: extractDeclarations(filePath, adapter, sourceCode, ast?)
 */

import type { StyleToken, TailwindThemeTokens } from '../facts/styles.js';
import { loadTailwindConfig } from './tailwindConfigLoader.js';
export { extractDeclarations, collectStyleBlocks, collectCssInJsBlocks, extractDeclarationsFromBlock } from '../languages/css/styleDeclarations.js';
export type { StyleBlock } from '../languages/css/styleDeclarations.js';

/**
 * Extract CSS custom property definitions from all CSS/SCSS files
 * and produce design tokens.
 *
 * @param filePath - Project-relative file path
 * @param sourceCode - Raw file content
 * @returns The CSS custom property tokens.
 */
export function extractTokens(
  filePath: string,
  sourceCode: string,
): StyleToken[] {
  // .css tokens are extracted via the AST pipeline (extractTokensFromCSSAst).
  // SCSS stays on the regex path since tree-sitter-css is not an SCSS grammar.
  const ext = filePath.includes('.') ? filePath.slice(filePath.lastIndexOf('.')) : '';
  if (ext !== '.scss') return [];

  const tokens: StyleToken[] = [];
  const varRegex = /--([a-zA-Z0-9_-]+)\s*:\s*([^;};]+)/g;
  let match: RegExpExecArray | null;

  while ((match = varRegex.exec(sourceCode)) !== null) {
    const name = match[1].trim();
    const value = match[2].trim();
    if (name && value) {
      tokens.push({
        name: `--${name}`,
        value,
        filePath,
        mechanism: 'css-custom-property',
      });
    }
  }

  return tokens;
}

/**
 * Load Tailwind tokens, optionally from a cached result.
 *
 * @param projectRoot - Project root to load the config from.
 * @param existing - Optional pre-loaded tokens to return directly.
 * @returns The Tailwind theme tokens.
 */
export function getOrLoadTailwindTokens(
  projectRoot: string,
  existing?: TailwindThemeTokens,
): TailwindThemeTokens {
  if (existing) return existing;
  return loadTailwindConfig(projectRoot).tokens;
}
