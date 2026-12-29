/**
 * The import statements of a source file, read from its text: each module
 * specifier with its local names and form (default, named, namespace,
 * side-effect, require).
 */

import type { AST, LanguageAdapter } from '../types.js';
import { parseFile } from '../adapterBridge.js';
import { LanguageRegistry } from '../LanguageRegistry.js';

/**
 * `source` with the text of every comment, template literal and multi-line string blanked to spaces, newlines kept,
 * so a line that begins inside one (generated code, a code sample, commented-out imports) is never
 * read as an import and every line number is unchanged. The parse tree says what is text: a hand
 * scan cannot tell a backtick in JSX text (`<kbd>`</kbd>`) or a regex after `)` from a template's
 * start, and blanked the rest of the file. A template's `${}` substitutions are code and are kept.
 * @param source - The file's text.
 * @param ast - Its parse tree; its node ranges index `source`.
 * @param adapter - The adapter that parsed it, which says what a comment and a template are.
 * @returns `source` at the same length, comment and template text as spaces.
 */
export function maskNonCode(source: string, ast: AST, adapter: LanguageAdapter): string {
  const out = source.split('');
  const blank = (from: number, to: number): void => { for (let i = from; i < to; i++) if (out[i] !== '\n') out[i] = ' '; };
  const stack = [ast.root];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    if (adapter.isComment(n)) { blank(n.range[0], n.range[1]); continue; }
    // A string that spans lines without interpolating (Go's raw `…`) is text throughout.
    if (adapter.isStringLiteral(n) && !adapter.isTemplateLiteral(n)) {
      if (source.slice(n.range[0], n.range[1]).includes('\n')) blank(n.range[0], n.range[1]);
      continue;
    }
    if (adapter.isTemplateLiteral(n)) {
      // Its text fragments, not its substitutions.
      for (const c of adapter.getChildren(n)) if (adapter.isStringContent(c)) blank(c.range[0], c.range[1]); else stack.push(c);
      continue;
    }
    for (const c of adapter.getChildren(n)) stack.push(c); // not a spread: a 100k-element array overflows the call
  }
  return out.join('');
}

/**
 * The import statements of a file known only by path and text: parsed here to mask its comments
 * and templates. A file no adapter parses is read as it is.
 * @param filePath - The file's path, which picks the adapter.
 * @param content - The file's text.
 * @returns Its import statements; empty when it has none.
 */
export function parseSourceImports(filePath: string, content: string): ReturnType<typeof parseFileImports> {
  const ast = parseFile(filePath, content);
  const adapter = ast ? LanguageRegistry.getInstance().getAdapterForFile(filePath) : null;
  try {
    return parseFileImports(ast && adapter ? maskNonCode(content, ast, adapter) : content);
  } finally {
    ast?.dispose();
  }
}

/**
 * Parse import statements from raw file content.
 *
 * Handles: import default, import named, import namespace, import side-effect,
 * require default, require destructured.
 * Multi-line imports supported via {}-accumulation.
 * @param content The file's text, its comments and templates already blanked (`maskNonCode`).
 * @returns The parsed import statements.
 */
export function parseFileImports(
  content: string,
): Array<{ source: string; localNames: string[]; form: 'default' | 'named' | 'namespace' | 'side-effect' | 'require'; line: number }> {
  const results: Array<{
    source: string;
    localNames: string[];
    form: 'default' | 'named' | 'namespace' | 'side-effect' | 'require';
    line: number;
  }> = [];

  const lines = content.split('\n');
  let multiLineBuf: string | null = null;
  let multiLineStart: number = 0;

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    const lineNum = i + 1;

    // Skip comments and empty lines
    if (!line || line.startsWith('//') || line.startsWith('/*') || line.startsWith('*')) continue;

    // Handle multi-line imports
    if (multiLineBuf !== null) {
      multiLineBuf += ' ' + line;
      if (line.includes('}') || line.includes("'") || line.includes('"')) {
        line = multiLineBuf;
        multiLineBuf = null;
      } else {
        continue;
      }
    }

    // Detect multi-line import start: "import {" with no closing "}" and no "from" yet
    if (line.startsWith('import') && line.includes('{') && !line.includes('}') && !line.includes('from')) {
      multiLineBuf = line;
      multiLineStart = lineNum;
      continue;
    }

    const effectiveLine = multiLineStart > 0 ? multiLineStart : lineNum;
    multiLineStart = 0; // reset after use

    // `import type { X }` / `import type X from` / `import type * as T`: the
    // `type` modifier is not a binding, so the statement has the form of the
    // rest (`import type from './type'` keeps `type` as its default binding).
    line = line.replace(/^import\s+type\s+(?=[{*]|\w+\s*(?:,|from\b))/, 'import ');

    // import 'source' or import "source" (side-effect)
    const sideEffectMatch = line.match(/^import\s+['"]([^'"]+)['"]\s*;?\s*$/);
    if (sideEffectMatch) {
      results.push({ source: sideEffectMatch[1], localNames: [], form: 'side-effect', line: effectiveLine });
      continue;
    }

    // import * as Name from 'source' (namespace)
    const nsMatch = line.match(/^import\s+\*\s+as\s+(\w+)\s+from\s+['"]([^'"]+)['"]/);
    if (nsMatch) {
      results.push({ source: nsMatch[2], localNames: [nsMatch[1]], form: 'namespace', line: effectiveLine });
      continue;
    }

    // import DefaultName from 'source' (default)
    // import DefaultName, { ... } from 'source' (default + named) — classify as default
    const defaultMatch = line.match(
      /^import\s+(\w+)\s*,?\s*(?:\{[^}]*\})?\s*from\s+['"]([^'"]+)['"]/,
    );
    if (defaultMatch) {
      const namedPart = line.match(/\{([^}]+)\}/);
      const localNames = [defaultMatch[1]];
      // Strip "as" aliases (keep local name = what comes after "as", else the imported name)
      if (namedPart) {
        const resolved = namedPart[1].split(',').map((n) => {
          const trimmed = n.trim();
          const asMatch = trimmed.match(/^(\w+)\s+as\s+(\w+)$/);
          return asMatch ? asMatch[2] : trimmed;
        }).filter(Boolean);
        localNames.push(...resolved);
      }
      results.push({ source: defaultMatch[2], localNames, form: 'default', line: effectiveLine });
      continue;
    }

    // import { X, Y } from 'source' (named only)
    const namedMatch = line.match(/^import\s+\{([^}]+)\}\s*from\s+['"]([^'"]+)['"]/);
    if (namedMatch) {
      const names = namedMatch[1]
        .split(',')
        .map((n) => {
          const trimmed = n.trim();
          const asMatch = trimmed.match(/^(\w+)\s+as\s+(\w+)$/);
          return asMatch ? asMatch[2] : trimmed;
        })
        .filter(Boolean);
      results.push({ source: namedMatch[2], localNames: names, form: 'named', line: effectiveLine });
      continue;
    }

    // const X = require('source') (require default)
    const reqDefMatch = line.match(
      /(?:const|let|var)\s+(\w+)\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/,
    );
    if (reqDefMatch) {
      results.push({ source: reqDefMatch[2], localNames: [reqDefMatch[1]], form: 'require', line: effectiveLine });
      continue;
    }

    // const { X, Y } = require('source') (require named)
    const reqNamedMatch = line.match(
      /(?:const|let|var)\s*\{([^}]+)\}\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/,
    );
    if (reqNamedMatch) {
      const names = reqNamedMatch[1]
        .split(',')
        .map((n) => {
          const trimmed = n.trim();
          // Handle renaming: { foo: bar } → local name is 'bar'
          const colonMatch = trimmed.match(/^(\w+)\s*:\s*(\w+)$/);
          return colonMatch ? colonMatch[2] : trimmed;
        })
        .filter(Boolean);
      results.push({ source: reqNamedMatch[2], localNames: names, form: 'named', line: effectiveLine });
      continue;
    }
  }

  return results;
}
