/**
 * Style declarations read from one file, whatever writes them: SCSS rule
 * sets, class attributes and `<style>` blocks in markup, and in TS/JS the
 * CSS-in-JS bodies, inline style objects and Tailwind utility classes
 * (expanded through the project's theme tokens, which the caller resolves).
 * Plain `.css` files are read by cssAstExtractor.ts.
 */

import { walkASTNodes } from '../astWalk.js';
import type { AST, ASTNode } from '../types.js';
import type { NormalizedDeclaration, StyleMechanism, UnreadStyleSource, TailwindThemeTokens } from '../../facts/styles.js';
import { normalizeValue, expandShorthand } from '../../core/cssValues.js';
import { expandUtility } from './tailwindExpander.js';
import { STYLE_MARKUP_EXTENSIONS, getSourceExtensions } from '../../utils/fileDiscovery.js';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Extract all style declarations from a file.
 *
 * Dispatches to the correct sub-extractor based on file extension.
 * Returns an empty array for files that don't contain styles.
 *
 * @param filePath - Project-relative file path
 * @param adapter - Language adapter for this file
 * @param sourceCode - Raw file content
 * @param ast - Optional pre-parsed AST (avoids re-parsing)
 * @param tailwindTokens - Optional pre-loaded Tailwind tokens (avoids re-loading per file)
 * @param unreadSources - Output list collecting unread style sources
 * @returns The normalized style declarations extracted from the file (empty for non-style files).
 */
export function extractDeclarations(
  filePath: string,
  sourceCode: string,
  ast?: AST,
  tailwindTokens?: TailwindThemeTokens,
  unreadSources?: UnreadStyleSource[],
): NormalizedDeclaration[] {
  const ext = filePath.includes('.') ? filePath.slice(filePath.lastIndexOf('.')) : '';

  // Markup/component files — extract class attributes + embedded <style> blocks.
  // Membership is derived from the shared STYLE_MARKUP_EXTENSIONS (single source
  // of truth) so a newly supported dialect is handled here automatically rather
  // than silently dropped from a hand-maintained `case` list (the `.astro`
  // silent-drop bug, Spec 42 R2).
  if (STYLE_MARKUP_EXTENSIONS.includes(ext)) {
    return extractFromHTML(filePath, sourceCode, tailwindTokens, unreadSources);
  }

  switch (ext) {
    // .css files are read from the CSS AST (cssAstExtractor.ts, through the
    // phase model's CSS style-declarations producer). SCSS stays on the
    // regex path because tree-sitter-css is not an SCSS grammar.
    case '.scss':
      return extractRuleSetsFromSCSS(filePath, sourceCode);
    case '.tsx':
    case '.jsx':
    case '.ts':
    case '.js':
    case '.mts':
    case '.cts':
    case '.mjs':
    case '.cjs':
      return extractFromTypeScript(filePath, sourceCode, ast, tailwindTokens);
    default:
      // Not a style-bearing extension. Known source (`.css`/`.scss` — handled by
      // the AST pipeline — plus JSON/Go/SQL/TOML/Prisma owned by other analyzers)
      // is skipped silently; any *other* extension is unhandled — record it so
      // undefined-class findings carry it as incomplete-definition context instead
      // of silently dropping the file type. This is the loud backstop for the next
      // dialect that isn't added to the known set.
      if (unreadSources && ext && !getSourceExtensions().has(ext)) {
        unreadSources.push({ filePath, reason: `unsupported source extension: ${ext}` });
      }
      return [];
  }
}

// ---------------------------------------------------------------------------
// Sub-extractor: CSS / SCSS
// ---------------------------------------------------------------------------

function extractRuleSetsFromSCSS(
  filePath: string,
  sourceCode: string,
): NormalizedDeclaration[] {
  const declarations: NormalizedDeclaration[] = [];
  extractRuleSets(sourceCode, filePath, declarations);
  return declarations;
}

/**
 * Parse CSS content using regex to extract rule sets and their declarations.
 *
 * This is a pragmatic approach: regex is simpler and faster than full tree-sitter
 * parsing for declaration extraction. The tree-sitter adapter handles structural
 * analysis when needed.
 */
function extractRuleSets(
  css: string,
  filePath: string,
  declarations: NormalizedDeclaration[],
  mechanism: StyleMechanism = 'scss',
  parent?: { selector: string; atRules: readonly string[] },
): void {
  // Track current context (selector, at-rule)
  // Regex approach: find rule blocks with their selectors
  let i = 0;
  let atRuleStack: string[] = [...(parent?.atRules ?? [])];

  while (i < css.length) {
    // Skip whitespace
    while (i < css.length && (css[i] === ' ' || css[i] === '\t' || css[i] === '\n' || css[i] === '\r')) {
      i++;
    }
    if (i >= css.length) break;

    // Skip comments
    if (css[i] === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    if (css[i] === '/' && css[i + 1] === '/') {
      const end = css.indexOf('\n', i);
      if (end === -1) break;
      i = end + 1;
      continue;
    }

    // Detect @-rules
    if (css[i] === '@') {
      const semiIdx = css.indexOf(';', i);
      const braceIdx = css.indexOf('{', i);
      const endIdx = semiIdx !== -1 && semiIdx < (braceIdx !== -1 ? braceIdx : Infinity)
        ? semiIdx : braceIdx;

      if (endIdx !== -1) {
        const afterAt = css.slice(i + 1, endIdx).trim();

        if (braceIdx !== -1 && braceIdx === endIdx) {
          // @media, @supports, @keyframes — has a block
          atRuleStack.push(afterAt);
          i = braceIdx + 1;
        } else {
          // @import, @charset — no block
          i = endIdx + 1;
        }
        continue;
      }
    }

    // Handle closing brace of enclosing @-rule before the next opening brace.
    // Without this, the parser never knows when to exit an @-rule block and
    // stays inside it forever, corrupting all subsequent selector extraction.
    const nextClose = css.indexOf('}', i);
    if (nextClose !== -1) {
      const nextOpen = css.indexOf('{', i);
      if (nextOpen === -1 || nextClose < nextOpen) {
        if (atRuleStack.length > 0) {
          atRuleStack.pop();
        }
        i = nextClose + 1;
        continue;
      }
    }

    // Find the start of a rule set: selector { ... }
    const braceOpen = css.indexOf('{', i);
    if (braceOpen === -1) break;

    // Extract the selector (everything between last } and {)
    const selectorStart = findSelectorStart(css, braceOpen);
    const written = stripAllBlockComments(css.slice(selectorStart, braceOpen)).trim();
    const selector = parent && written && !written.startsWith('@') ? nestedSelector(parent.selector, written) : written;

    if (!selector || selector === '}' || selector.startsWith('@')) {
      i = braceOpen + 1;
      continue;
    }

    // Find matching closing brace
    const braceClose = findMatchingBrace(css, braceOpen);
    if (braceClose === -1) {
      i = braceOpen + 1;
      continue;
    }

    // Extract declarations inside this block: the rule's own, then each nested
    // rule's (SCSS, stylis), read against this selector and at-rules.
    const block = css.slice(braceOpen + 1, braceClose);
    const nested = block.includes('{');
    extractDeclarationsFromBlock(nested ? withoutNestedRules(block) : block, declarations, {
      filePath,
      mechanism,
      selector,
      variantContext: atRuleStack.length > 0 ? atRuleStack.join(', ') : null,
      baseLine: css.slice(0, braceOpen).split('\n').length,
    });
    if (nested) {
      // Padded so offsets and line numbers inside the block stay those of the file.
      const padded = css.slice(0, braceOpen + 1).replace(/[^\n]/g, ' ') + block;
      extractRuleSets(padded, filePath, declarations, mechanism, { selector, atRules: atRuleStack });
    }

    i = braceClose + 1;
  }
}

function findSelectorStart(css: string, braceOpen: number): number {
  // Walk backwards from braceOpen, skip whitespace
  let i = braceOpen - 1;
  while (i >= 0 && (css[i] === ' ' || css[i] === '\t' || css[i] === '\n' || css[i] === '\r')) {
    i--;
  }
  if (i < 0) return 0;

  // Now find the start of this selector: previous } or start of file
  // Walk backwards finding the start of the line or previous closing brace
  let depth = 0;
  while (i >= 0) {
    if (css[i] === '}') {
      // When we find a } at depth 0, it's the closing brace of the
      // preceding rule block — the selector starts right after it.
      if (depth === 0) {
        // Skip whitespace after the }
        let j = i + 1;
        while (j < css.length && (css[j] === ' ' || css[j] === '\t' || css[j] === '\n' || css[j] === '\r')) {
          j++;
        }
        return j;
      }
      depth++;
      i--;
    } else if (css[i] === '{') {
      depth--;
      if (depth < 0) {
        // We hit an opening brace — selector starts after it
        return i + 1;
      }
      i--;
    } else if (css[i] === ';' && depth === 0) {
      // The end of a declaration (or `@import …;`) before a nested rule's selector.
      return i + 1;
    } else {
      i--;
    }
  }

  return 0;
}

/**
 * A rule set's block with its nested rules (`[data-theme='dark'] & { … }`,
 * `&:hover { … }`) blanked out, newlines kept: what is left is the rule's own
 * declarations, at their own line numbers.
 */
function withoutNestedRules(block: string): string {
  let out = block;
  for (let i = out.indexOf('{'); i !== -1; i = out.indexOf('{', i + 1)) {
    const close = findMatchingBrace(out, i);
    if (close === -1) break;
    const start = findSelectorStart(out, i);
    out = out.slice(0, start) + out.slice(start, close + 1).replace(/[^\n]/g, ' ') + out.slice(close + 1);
    i = close;
  }
  return out;
}

/** A nested selector resolved against its parent: `&` is the parent; otherwise it is a descendant of it. */
function nestedSelector(parent: string, nested: string): string {
  return nested.split(',').map((part) => {
    const p = part.trim();
    return p.includes('&') ? p.replace(/&/g, parent) : `${parent} ${p}`;
  }).join(', ');
}

function findMatchingBrace(css: string, openIdx: number): number {
  let depth = 1;
  let i = openIdx + 1;

  while (i < css.length && depth > 0) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') depth--;
    // Skip strings
    else if (css[i] === '"' || css[i] === "'") {
      const quote = css[i];
      i++;
      while (i < css.length && css[i] !== quote) {
        if (css[i] === '\\') i++;
        i++;
      }
    }
    else if (css[i] === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      if (end === -1) return -1;
      i = end + 1;
      continue;
    }
    i++;
  }

  return depth === 0 ? i - 1 : -1;
}

/**
 * Strip all `/* ... *​/` block comments from a string, looping until none remain.
 * Handles multiple comments on a single line and incomplete (unclosed) comments.
 * A comment's newlines are kept, so each line of the result is the same line of
 * the input and a declaration's line can be counted from it.
 */
function stripAllBlockComments(s: string): string {
  let result = '';
  let remaining = s;
  while (remaining.length > 0) {
    const start = remaining.indexOf('/*');
    if (start === -1) {
      result += remaining;
      break;
    }
    result += remaining.slice(0, start);
    const end = remaining.indexOf('*/', start + 2);
    if (end === -1) break; // unclosed comment — discard the rest
    result += remaining.slice(start, end).replace(/[^\n]/g, '');
    remaining = remaining.slice(end + 2);
  }
  return result;
}

/**
 * Extract `property: value;` declarations from a CSS block into the given list.
 *
 * @param block - The CSS block text to parse.
 * @param declarations - Output list declarations are appended to.
 * @param ctx - Extraction context: `filePath` (project-relative path for the
 *   declaration), `mechanism` (the style mechanism the declarations come from),
 *   `selector` (the selector context for the block), `variantContext` (the
 *   variant context, or null when none), and `baseLine` (the source line the
 *   block's text starts on: the line of its `{` or opening backtick).
 */
export function extractDeclarationsFromBlock(
  block: string,
  declarations: NormalizedDeclaration[],
  ctx: {
    filePath: string;
    mechanism: StyleMechanism;
    selector: string;
    variantContext: string | null;
    baseLine: number;
  },
): void {
  const { filePath, mechanism, selector, variantContext, baseLine } = ctx;
  // Strip all block comments from the entire block before splitting into lines.
  // CSS comments are not line-scoped; per-line stripping silently preserves
  // comment tail text when `/*` is on one line and `*/` is on another.
  const cleanBlock = stripAllBlockComments(block);
  const lines = cleanBlock.split('\n');

  // Parse each line for property: value; declarations
  let lineInBlock = 0;
  let buffer = '';

  for (const line of lines) {
    lineInBlock++;
    const trimmed = line.trim();

    // Skip empty lines (comments that were stripped become empty)
    if (!trimmed) {
      if (buffer) {
        // Multi-line value continuation
        buffer += ' ';
        continue;
      }
      continue;
    }

    // Accumulate the line into the buffer
    if (trimmed) buffer += (buffer ? ' ' : '') + trimmed;

    // Handle @apply directives — collect as synthetic declarations so CSS
    // selector context is available for class-name discovery. @apply uses no
    // colon, so it would be silently skipped by the colon-based branch below.
    if (buffer.startsWith('@apply ')) {
      const semiIdx = buffer.indexOf(';');
      if (semiIdx !== -1) {
        const applyValue = buffer.slice(7, semiIdx).trim();
        buffer = buffer.slice(semiIdx + 1).trim();
        if (applyValue && !applyValue.includes('{')) {
          declarations.push({
            property: 'apply',
            rawValue: applyValue,
            normalizedValue: { type: 'literal', value: applyValue },
            mechanism,
            filePath,
            line: baseLine + lineInBlock - 1,
            context: selector,
            variantContext,
            tokenRef: null,
          });
        }
      }
    }
    // Check if this buffer contains a complete declaration
    else if (buffer.includes(':')) {
      const semiIdx = buffer.indexOf(';');
      if (semiIdx !== -1) {
        const decl = buffer.slice(0, semiIdx).trim();
        const rest = buffer.slice(semiIdx + 1).trim();
        buffer = rest;

        const colonIdx = decl.indexOf(':');
        if (colonIdx !== -1) {
          const property = decl.slice(0, colonIdx).trim();
          const rawValue = decl.slice(colonIdx + 1).trim();

          if (property && rawValue && !property.includes('{') && !rawValue.includes('{')) {
            const normalizedValue = normalizeValue(rawValue, property);

            // Expand shorthands
            const expanded = expandShorthand(property, rawValue, normalizedValue);
            for (const exp of expanded) {
              declarations.push({
                property: exp.property,
                rawValue: exp.rawValue,
                normalizedValue: exp.normalizedValue,
                mechanism,
                filePath,
                line: baseLine + lineInBlock - 1,
                context: selector,
                variantContext,
                tokenRef: property.startsWith('--') ? property : (rawValue.trim().startsWith('var(') ? extractTokenRef(rawValue) : null),
              });
            }
          }
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Sub-extractor: TypeScript / JSX
// ---------------------------------------------------------------------------

function extractFromTypeScript(
  filePath: string,
  sourceCode: string,
  ast?: AST,
  tailwindTokens?: TailwindThemeTokens,
): NormalizedDeclaration[] {
  const declarations: NormalizedDeclaration[] = [];
  if (!ast) return declarations;

  // Walk the AST to find style-related nodes
  walkASTNodes(ast.root, (node) => {
    // 1. className/class attributes → Tailwind
    if (extractFromClassName(node, sourceCode, filePath, tailwindTokens, declarations)) return;

    // 2. style={{...}} attributes → Inline styles
    if (extractFromInlineStyle(node, sourceCode, filePath, declarations)) return;

    // 3. styled.div`...` / css`...` → CSS-in-JS
    if (extractFromCSSinJS(node, sourceCode, filePath, declarations)) return;
  });

  return declarations;
}

// ---------------------------------------------------------------------------
// Tailwind (className/class)
// ---------------------------------------------------------------------------

/** Record a `className` token list as tailwind declarations: expand each
 *  utility against the theme tokens when present, otherwise record the raw
 *  literal for later token resolution. Shared by the JSX and HTML extractors. */
function recordTailwindClasses(
  classNames: string[],
  tailwindTokens: TailwindThemeTokens | undefined,
  filePath: string,
  line: number,
  declarations: NormalizedDeclaration[],
): void {
  if (tailwindTokens) {
    for (const className of classNames) {
      const expanded = expandUtility(className, tailwindTokens, filePath, line);
      declarations.push(...expanded);
    }
  } else {
    for (const className of classNames) {
      declarations.push({
        property: 'class',
        rawValue: className,
        normalizedValue: { type: 'literal', value: className },
        mechanism: 'tailwind',
        filePath,
        line,
        context: null,
        variantContext: null,
        tokenRef: null,
      });
    }
  }
}

/** Record class tokens as tailwind declarations, each at its own line and column. */
function recordTailwindTokens(
  tokens: ClassToken[],
  sourceCode: string,
  tailwindTokens: TailwindThemeTokens | undefined,
  filePath: string,
  declarations: NormalizedDeclaration[],
): void {
  for (const token of tokens) {
    const { line, column } = lineAndColumn(sourceCode, token.offset);
    const before = declarations.length;
    recordTailwindClasses([token.name], tailwindTokens, filePath, line, declarations);
    for (let i = before; i < declarations.length; i++) declarations[i] = { ...declarations[i], column };
  }
}

function extractFromClassName(
  node: ASTNode,
  sourceCode: string,
  filePath: string,
  tailwindTokens: TailwindThemeTokens | undefined,
  declarations: NormalizedDeclaration[],
): boolean {
  if (node.type !== 'jsx_attribute') return false;

  // Get the attribute name
  const attrName = getJSXAttributeName(node, sourceCode);
  if (!attrName || !['className', 'class', 'classname'].includes(attrName)) return false;

  // Get the attribute value
  const valueNode = findChildByType(node, 'string');
  if (valueNode) {
    // Static string: className="flex bg-red-500"
    let rawValue = sourceCode.slice(valueNode.range[0], valueNode.range[1]);
    // Strip quotes
    if ((rawValue.startsWith('"') && rawValue.endsWith('"')) ||
        (rawValue.startsWith("'") && rawValue.endsWith("'"))) {
      rawValue = rawValue.slice(1, -1);
    }

    // Each class at its own place (a long className can span lines).
    const quoted = /^["']/.test(sourceCode[valueNode.range[0]] ?? '') ? 1 : 0;
    const tokens = classTokens(rawValue, valueNode.range[0] + quoted);
    recordTailwindTokens(tokens, sourceCode, tailwindTokens, filePath, declarations);
  } else {
    // Dynamic expression: className={clsx(...)} or className={`...`}
    const exprNode = findChildByType(node, 'jsx_expression');
    if (exprNode) {
      const line = getLine(sourceCode, node.range[0]);
      const exprText = sourceCode.slice(exprNode.range[0], exprNode.range[1]);
      // Each class in each string of the expression at its own line and column,
      // so the same class in two ternary arms is two findings in two places.
      const tokens = extractStaticStringsFromExpression(exprText)
        .map((t) => ({ name: t.name, offset: exprNode.range[0] + t.offset }));
      if (tailwindTokens && tokens.length > 0) recordTailwindTokens(tokens, sourceCode, tailwindTokens, filePath, declarations);

      // Mark as potentially unresolvable (for R3.3 exempt handling)
      if (exprText.includes('clsx') || exprText.includes('classnames') || exprText.includes('`')) {
        // Record the unresolvable marker as a declaration with null normalized value
        declarations.push({
          property: 'class',
          rawValue: exprText.length > 80 ? exprText.slice(0, 77) + '...' : exprText,
          normalizedValue: null,
          mechanism: 'tailwind',
          filePath,
          line,
          context: null,
          variantContext: null,
          tokenRef: null,
        });
      }
    }
  }

  return true;
}

// ---------------------------------------------------------------------------
// Inline styles (style={{...}})
// ---------------------------------------------------------------------------

function extractFromInlineStyle(
  node: ASTNode,
  sourceCode: string,
  filePath: string,
  declarations: NormalizedDeclaration[],
): boolean {
  if (node.type !== 'jsx_attribute') return false;

  const attrName = getJSXAttributeName(node, sourceCode);
  if (attrName !== 'style') return false;

  const exprNode = findChildByType(node, 'jsx_expression');
  if (!exprNode) return false;

  const line = getLine(sourceCode, node.range[0]);
  const exprText = sourceCode.slice(exprNode.range[0], exprNode.range[1]);

  // Strip { } wrapping
  const inner = exprText.slice(1, -1).trim();

  // Extract static property: value pairs from the object expression
  const propertyPairs = parseStyleObjectExpression(inner);
  for (const { property, value } of propertyPairs) {
    const camelToCss = camelToKebab(property);
    const normalizedValue = normalizeValue(value, camelToCss);

    declarations.push({
      property: camelToCss,
      rawValue: value,
      normalizedValue,
      mechanism: 'inline',
      filePath,
      line,
      context: null,
      variantContext: null,
      tokenRef: value.trim().startsWith('var(') ? extractTokenRef(value) : null,
    });
  }

  // If there were dynamic parts (template literals, variables), mark them
  if (inner.includes('${') || inner.includes('?') || inner.includes('&&')) {
    declarations.push({
      property: 'style',
      rawValue: inner.length > 80 ? inner.slice(0, 77) + '...' : inner,
      normalizedValue: null,
      mechanism: 'inline',
      filePath,
      line,
      context: null,
      variantContext: null,
      tokenRef: null,
    });
  }

  return true;
}

function parseStyleObjectExpression(expr: string): Array<{ property: string; value: string }> {
  const pairs: Array<{ property: string; value: string }> = [];

  // Simple regex-based property: value extraction from JS object expressions
  // Handles: property: 'value', property: "value", property: 42, property: 3.14
  const propRegex = /([a-zA-Z_$][a-zA-Z0-9_$]*)\s*:\s*(?:'([^']*)'|"([^"]*)"|`([^`]*)`|([\d.]+))/g;
  let match: RegExpExecArray | null;

  while ((match = propRegex.exec(expr)) !== null) {
    const property = match[1];
    const value = match[2] ?? match[3] ?? match[4] ?? match[5];

    if (property && value !== undefined) {
      pairs.push({ property, value });
    }
  }

  return pairs;
}

// ---------------------------------------------------------------------------
// CSS-in-JS (styled-components / emotion)
// ---------------------------------------------------------------------------

/**
 * Collect the cleaned CSS body of one CSS-in-JS tagged-template `call_expression`
 * node, or null when the node is not a CSS-in-JS template. This is the single
 * source of truth for *which* templates count as CSS-in-JS and *what* their CSS
 * body text is: the declaration extractor (`extractFromCSSinJS`) and the
 * defined-class harvest (`harvestCssInJsStyleClasses`) both read it, so the two
 * can never disagree on a template boundary.
 *
 * Tagged templates (styled.div`...` / css`...`) parse as a `call_expression`
 * whose argument is a `template_string` — the WASM grammar emits no
 * `tagged_template_expression` node. Guard on the template argument so a plain
 * function call never reaches the tag-match below.
 *
 * @param node The candidate `call_expression` node to test.
 * @param sourceCode The raw TS/JS source, used to slice the template literal.
 * @returns The cleaned CSS body with `${…}` expressions replaced by a
 *   `dynamic` placeholder, or null when `node` is not a CSS-in-JS template.
 */
function collectCssInJsBody(node: ASTNode, sourceCode: string): string | null {
  if (node.type !== 'call_expression') return null;
  if (!findChildByType(node, 'template_string')) return null;

  const nodeText = sourceCode.slice(node.range[0], node.range[1]);

  // Check for styled.xxx or css tag
  const tagMatch = nodeText.match(/^(styled\.[a-zA-Z]+|css|keyframes|createGlobalStyle|injectGlobal)\s*(?:\()?\s*`/);
  if (!tagMatch) return null;

  // Extract the template literal content
  const templateStart = nodeText.indexOf('`');
  if (templateStart === -1) return null;

  // Find the closing backtick (accounting for escape sequences)
  let templateEnd = templateStart + 1;
  while (templateEnd < nodeText.length) {
    if (nodeText[templateEnd] === '`' && nodeText[templateEnd - 1] !== '\\') {
      break;
    }
    templateEnd++;
  }

  const template = nodeText.slice(templateStart + 1, templateEnd);

  return withoutInterpolations(template);
}

/**
 * A template body with each `${…}` replaced by a placeholder, matched by brace
 * depth (`${({ theme }) => theme.ink}` holds braces of its own) and keeping the
 * newlines it spanned so line numbers after it stay right.
 */
function withoutInterpolations(template: string): string {
  let out = '';
  let i = 0;
  while (i < template.length) {
    const start = template.indexOf('${', i);
    if (start === -1) return out + template.slice(i);
    let depth = 1;
    let j = start + 2;
    for (; j < template.length && depth > 0; j++) {
      if (template[j] === '{') depth++;
      else if (template[j] === '}') depth--;
    }
    out += template.slice(i, start) + '/* dynamic */' + '\n'.repeat((template.slice(start, j).match(/\n/g) ?? []).length);
    i = j;
  }
  return out;
}

/**
 * Collect every CSS-in-JS template body in a TS/JS AST, in source order. Shared
 * by the defined-class harvest (`harvestCssInJsStyleClasses`), which routes each
 * body through the CSS parser rather than the line-splitting declaration path.
 *
 * @param ast The parsed TS/JS AST to walk for CSS-in-JS templates.
 * @param sourceCode The raw TS/JS source, used to slice each template body.
 * @returns Every CSS-in-JS template body in source order.
 */
export function collectCssInJsBlocks(ast: AST, sourceCode: string): string[] {
  const bodies: string[] = [];
  walkASTNodes(ast.root, (node) => {
    const body = collectCssInJsBody(node, sourceCode);
    if (body !== null) bodies.push(body);
  });
  return bodies;
}

/** The context of a declaration in one element's CSS-in-JS body (`styled.div\`…\``, `css\`…\``). */
export const STYLED_ELEMENT_CONTEXT = 'styled';

/** A tagged template whose body is a whole stylesheet, not one element's declarations. */
const GLOBAL_STYLE_TAG = /^(?:createGlobalStyle|injectGlobal)\s*(?:\()?\s*`/;

function extractFromCSSinJS(
  node: ASTNode,
  sourceCode: string,
  filePath: string,
  declarations: NormalizedDeclaration[],
): boolean {
  const body = collectCssInJsBody(node, sourceCode);
  if (body === null) return false;
  const line = getLine(sourceCode, node.range[0]);

  // A global style is a stylesheet: its rule sets (`:root { --ink: … }`,
  // `body { … }`) carry their own selectors, read like a markup `<style>` block.
  if (GLOBAL_STYLE_TAG.test(sourceCode.slice(node.range[0], node.range[1]))) {
    extractRuleSets('\n'.repeat(line - 1) + body, filePath, declarations, 'css-in-js');
    return true;
  }

  // Parse the CSS template content
  if (body.includes(':')) {
    extractDeclarationsFromBlock(body, declarations, {
      filePath,
      mechanism: 'css-in-js',
      selector: STYLED_ELEMENT_CONTEXT,
      variantContext: null,
      baseLine: line,
    });
  }

  return true;
}

// ---------------------------------------------------------------------------
// Sub-extractor: HTML (limited)
// ---------------------------------------------------------------------------

function extractFromHTML(
  filePath: string,
  sourceCode: string,
  tailwindTokens?: TailwindThemeTokens,
  unreadSources?: UnreadStyleSource[],
): NormalizedDeclaration[] {
  const declarations: NormalizedDeclaration[] = [];

  // Embedded <style> blocks (Astro/Vue/Svelte) — extract the CSS text and feed
  // it to the same rule-set parser the .scss path uses (Spec 42 R1). Blocks with
  // an unsupported dialect (sass/less/stylus/…) are recorded as unread (R2).
  extractStyleBlocks(filePath, sourceCode, declarations, unreadSources);

  // Simple class attribute extraction from HTML
  const classRegex = /class(Name)?\s*=\s*"([^"]*)"/g;
  let match: RegExpExecArray | null;

  while ((match = classRegex.exec(sourceCode)) !== null) {
    const classValue = match[2];
    const line = sourceCode.slice(0, match.index).split('\n').length;
    const classNames = classValue.split(/\s+/).filter(Boolean);

    recordTailwindClasses(classNames, tailwindTokens, filePath, line, declarations);
  }

  // Inline style attributes
  const styleRegex = /style\s*=\s*"([^"]*)"/g;
  while ((match = styleRegex.exec(sourceCode)) !== null) {
    const styleValue = match[1];
    const line = sourceCode.slice(0, match.index).split('\n').length;

    // Parse CSS declarations from the style attribute
    const parts = styleValue.split(';').filter(Boolean);
    for (const part of parts) {
      const colonIdx = part.indexOf(':');
      if (colonIdx !== -1) {
        const property = part.slice(0, colonIdx).trim();
        const value = part.slice(colonIdx + 1).trim();
        if (property && value) {
          const normalizedValue = normalizeValue(value, property);
          declarations.push({
            property,
            rawValue: value,
            normalizedValue,
            mechanism: 'inline',
            filePath,
            line,
            context: null,
            variantContext: null,
            tokenRef: null,
          });
        }
      }
    }
  }

  return declarations;
}

/** One embedded `<style>` block whose dialect the extractor can read. */
export interface StyleBlock {
  body: string;
  lang: 'css' | 'scss';
  /** Index of the first body character in the source (right after the opening
   *  `>`), used to map body line numbers back to the source file. */
  bodyStart: number;
}

/**
 * Collect the readable embedded `<style>` blocks from a markup source.
 *
 * This is the single source of truth for "which `<style>` blocks exist" — both
 * the declaration extractor (`extractStyleBlocks`) and the parser-based
 * defined-class harvest (`harvestMarkupStyleClasses`) consume it, so the two
 * can never disagree about block boundaries or dialect. The dialect is chosen
 * from the `lang`/`type` attribute:
 *   - `css` (or absent) → `css`
 *   - `scss` → `scss`
 *   - anything else (`sass`, `less`, `styl`, `postcss`, …) → reported to
 *     `onUnread` (and excluded), so `undefined-class` never asserts a class
 *     defined only in an unread dialect.
 *
 * @param sourceCode The raw markup source.
 * @param onUnread Optional callback receiving an unread dialect name.
 * @returns The readable (`css`/`scss`) style blocks in source order.
 */
export function collectStyleBlocks(
  sourceCode: string,
  onUnread?: (lang: string) => void,
): StyleBlock[] {
  const blocks: StyleBlock[] = [];
  const styleRegex = /<style\b([^>]*)>([\s\S]*?)<\/style\s*>/gi;
  let match: RegExpExecArray | null;

  while ((match = styleRegex.exec(sourceCode)) !== null) {
    const attrs = match[1];
    const body = match[2];
    const bodyStart = match.index + match[0].indexOf('>') + 1;

    const langAttr = attrs.match(/\blang\s*=\s*["']?([a-zA-Z0-9-]+)/);
    const typeAttr = attrs.match(/\btype\s*=\s*["']?([a-zA-Z0-9-]+)/);
    const lang = (langAttr?.[1] ?? typeAttr?.[1] ?? '').toLowerCase();

    if (lang === '' || lang === 'css') {
      blocks.push({ body, lang: 'css', bodyStart });
    } else if (lang === 'scss') {
      blocks.push({ body, lang: 'scss', bodyStart });
    } else {
      onUnread?.(lang);
    }
  }

  return blocks;
}

/**
 * Extract `<style>…</style>` blocks from a markup source (Astro/Vue/Svelte).
 *
 * Each readable block's CSS text is fed to `extractRuleSets`, the same parser
 * the `.scss` path uses, so selectors (including `:global(.foo)`), at-rules,
 * and declarations are extracted identically. Unread dialects are recorded as
 * unread sources (see {@link collectStyleBlocks}).
 */
function extractStyleBlocks(
  filePath: string,
  sourceCode: string,
  declarations: NormalizedDeclaration[],
  unreadSources?: UnreadStyleSource[],
): void {
  const blocks = collectStyleBlocks(sourceCode, (lang) => {
    unreadSources?.push({
      filePath,
      reason: `unsupported style dialect: ${lang}`,
    });
  });

  for (const { body, lang, bodyStart } of blocks) {
    const mechanism: StyleMechanism = lang === 'scss' ? 'scss' : 'css';
    // Pad with newlines so that `extractRuleSets`' line arithmetic (which counts
    // newlines up to each `{`) maps onto source-file line numbers. Newlines are
    // whitespace, so selector extraction and at-rule parsing are unaffected.
    const bodyLine0 = sourceCode.slice(0, bodyStart).split('\n').length;
    const padded = '\n'.repeat(bodyLine0 - 1) + body;
    extractRuleSets(padded, filePath, declarations, mechanism);
  }
}

// ---------------------------------------------------------------------------
// AST Helpers
// ---------------------------------------------------------------------------


function findChildByType(node: ASTNode, type: string): ASTNode | null {
  if (!node.children) return null;
  for (const child of node.children) {
    if (child.type === type) return child;
  }
  return null;
}

function getJSXAttributeName(node: ASTNode, sourceCode: string): string | null {
  // The attribute name is typically stored in a property_identifier child
  if (!node.children) return null;

  for (const child of node.children) {
    if (child.type === 'property_identifier' || child.type === 'identifier') {
      return sourceCode.slice(child.range[0], child.range[1]);
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Miscellaneous Helpers
// ---------------------------------------------------------------------------

function getLine(sourceCode: string, offset: number): number {
  return sourceCode.slice(0, offset).split('\n').length;
}

function camelToKebab(str: string): string {
  return str.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

function extractTokenRef(rawValue: string): string | null {
  // Match `var(--token)` with optional whitespace and fallback values.
  // \s* handles `var( --token )`, and dropping the trailing \) lets it
  // match through fallback args like `var(--token, fallback)`.
  const match = rawValue.match(/var\(\s*(--[a-zA-Z0-9_-]+)/);
  return match ? match[1] : null;
}

function extractStaticStringsFromExpression(expr: string): ClassToken[] {
  const tokens: ClassToken[] = [];
  // Static string literals in a ternary, clsx call or array: each class token
  // with its offset in `expr` (past the opening quote).
  const strRegex = /'([^']*)'|"([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = strRegex.exec(expr)) !== null) {
    const str = match[1] ?? match[2];
    if (str) tokens.push(...classTokens(str, match.index + 1));
  }
  return tokens;
}

/** A class name and its offset in the text it was read from. */
interface ClassToken {
  name: string;
  offset: number;
}

/** The whitespace-separated class names of `text`, each with its offset plus `base`. */
function classTokens(text: string, base: number): ClassToken[] {
  const out: ClassToken[] = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push({ name: m[0], offset: base + m.index });
  return out;
}

/** The 1-indexed line and column of `offset` in `sourceCode`. */
function lineAndColumn(sourceCode: string, offset: number): { line: number; column: number } {
  const before = sourceCode.slice(0, offset);
  const lastNewline = before.lastIndexOf('\n');
  return { line: before.split('\n').length, column: offset - lastNewline };
}
