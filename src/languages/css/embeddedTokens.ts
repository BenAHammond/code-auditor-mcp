/**
 * Design tokens declared in CSS that lives inside another file: a markup
 * component's `<style>` block, or a CSS-in-JS global style. Each body is parsed
 * with the CSS (or SCSS) grammar and read by extractTokensFromCSSAst, so a token
 * there is judged exactly as in a stylesheet: nested rules, at-rules and theme
 * selectors decide whether it is a base value or an override.
 */
import { extractTokensFromCSSAst } from './cssAstExtractor.js';
import { parseFile } from '../adapterBridge.js';
import { LanguageRegistry } from '../LanguageRegistry.js';
import type { StyleToken } from '../../facts/styles.js';

/** One embedded stylesheet body and its dialect. */
export interface EmbeddedStyle {
  readonly body: string;
  readonly lang: 'css' | 'scss';
}

/**
 * The custom-property tokens the embedded bodies declare.
 *
 * @param filePath - The file the bodies are embedded in; each token names it.
 * @param styles - The bodies, each with its dialect.
 * @returns The tokens, in body order.
 */
export function tokensFromEmbeddedStyles(filePath: string, styles: readonly EmbeddedStyle[]): StyleToken[] {
  const registry = LanguageRegistry.getInstance();
  const tokens: StyleToken[] = [];
  for (const { body, lang } of styles) {
    // A synthetic path selects the grammar and its adapter; tokens name the real file.
    const syntheticPath = lang === 'scss' ? 'embedded.scss' : 'embedded.css';
    const adapter = registry.getAdapterForFile(syntheticPath);
    const ast = adapter ? parseFile(syntheticPath, body) : null;
    if (!adapter || !ast) continue;
    try {
      tokens.push(...extractTokensFromCSSAst(ast, adapter, filePath, body));
    } finally {
      ast.dispose?.();
    }
  }
  return tokens;
}
