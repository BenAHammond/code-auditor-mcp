/**
 * The import statements of a source file, read from its text: each module
 * specifier with its local names and form (default, named, namespace,
 * side-effect, require).
 */

/**
 * Parse import statements from raw file content.
 *
 * Handles: import default, import named, import namespace, import side-effect,
 * require default, require destructured.
 * Multi-line imports supported via {}-accumulation.
 * @param content The raw file content.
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

  const lines = maskMultiLineText(content).split('\n');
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

/**
 * `content` with the text of every template literal and block comment blanked
 * to spaces, newlines kept, so a line that begins inside one (generated code,
 * a code sample, commented-out imports) is never read as an import and every
 * line number is unchanged. Quoted strings cannot span lines, so they are kept;
 * they are still scanned so a backtick or comment marker inside one is not
 * taken for the start of a literal. `${}` substitutions are code and are kept.
 *
 * @param content - The raw file content.
 * @returns The content with multi-line literal and comment text blanked.
 */
function maskMultiLineText(content: string): string {
  const out = content.split('');
  const blank = (i: number): void => { if (out[i] !== '\n') out[i] = ' '; };
  // Brace depth of each open `${` substitution; the top is the innermost.
  const substitutions: number[] = [];
  let i = 0;
  /** Scan template text from `i` to its closing backtick or a `${`. */
  const template = (): void => {
    while (i < content.length) {
      const c = content[i];
      if (c === '\\') { blank(i); blank(i + 1); i += 2; continue; }
      if (c === '`') { i++; return; }
      if (c === '$' && content[i + 1] === '{') { substitutions.push(0); i += 2; return; }
      blank(i); i++;
    }
  };
  // The last code token before `i`, to tell a regex literal from division:
  // a `/` after an operand (a name, a number, a string, `)` `]` `}`) divides.
  let lastChar = '';
  let lastWord = '';
  const regexMayStart = (): boolean =>
    lastWord ? REGEX_PREFIX_KEYWORDS.has(lastWord) : !/[\w$)\]}'"`]/.test(lastChar);
  while (i < content.length) {
    const c = content[i];
    const next = content[i + 1];
    if (/\s/.test(c)) { i++; continue; }
    const tokenStart = i;
    if (c === '/' && next === '/') {
      while (i < content.length && content[i] !== '\n') i++;
    } else if (c === '/' && next === '*') {
      const end = content.indexOf('*/', i + 2);
      const stop = end < 0 ? content.length : end + 2;
      for (let j = i + 2; j < stop - 2; j++) blank(j);
      i = stop;
    } else if (c === '/' && regexMayStart()) {
      // A regex literal: its text (a `/*`, a backtick, a quote) is pattern, not code.
      let inClass = false;
      i++;
      while (i < content.length && content[i] !== '\n') {
        const r = content[i];
        if (r === '\\') { i += 2; continue; }
        if (r === '[') inClass = true;
        else if (r === ']') inClass = false;
        else if (r === '/' && !inClass) break;
        i++;
      }
      i++;
      while (i < content.length && /[a-z]/i.test(content[i])) i++;
    } else if (c === "'" || c === '"') {
      i++;
      while (i < content.length && content[i] !== c && content[i] !== '\n') i += content[i] === '\\' ? 2 : 1;
      i++;
    } else if (c === '`') {
      i++;
      template();
    } else if (substitutions.length > 0 && c === '{') {
      substitutions[substitutions.length - 1]++; i++;
    } else if (substitutions.length > 0 && c === '}') {
      i++;
      if (substitutions[substitutions.length - 1] === 0) { substitutions.pop(); template(); } else substitutions[substitutions.length - 1]--;
    } else {
      i++;
      if (/[\w$]/.test(c)) {
        while (i < content.length && /[\w$]/.test(content[i])) i++;
      }
    }
    const token = content.slice(tokenStart, i);
    if (!token.startsWith('//') && !token.startsWith('/*')) {
      lastWord = /^[A-Za-z_$][\w$]*$/.test(token) ? token : '';
      lastChar = token[token.length - 1] ?? '';
    }
  }
  return out.join('');
}

/** Keywords after which a `/` begins a regex literal, not a division. */
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
]);
