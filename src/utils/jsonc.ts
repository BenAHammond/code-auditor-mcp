/**
 * JSON with comments (JSONC), as tsconfig.json and wrangler.jsonc are written:
 * `//` and `/* *‍/` comments and trailing commas before `}` or `]`, all outside
 * double-quoted strings.
 */

/**
 * The text with JSONC's comments and trailing commas removed, leaving strings
 * untouched, so `JSON.parse` accepts it.
 * @param text - JSONC source.
 * @returns Plain JSON text.
 */
export function stripJsonc(text: string): string {
  if (!text) return text;
  let out = '';
  let i = 0;
  const n = text.length;
  let inString = false;
  while (i < n) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < n) { out += next; i += 2; continue; }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; i += 1; continue; }
    if (ch === '/' && next === '/') {
      while (i < n && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === ',') {
      // A trailing comma: only whitespace or comments stand between it and `}`/`]`.
      let j = i + 1;
      while (j < n) {
        if (/\s/.test(text[j])) { j += 1; continue; }
        if (text[j] === '/' && text[j + 1] === '/') { while (j < n && text[j] !== '\n') j += 1; continue; }
        if (text[j] === '/' && text[j + 1] === '*') { j += 2; while (j < n && !(text[j] === '*' && text[j + 1] === '/')) j += 1; j += 2; continue; }
        break;
      }
      if (text[j] === '}' || text[j] === ']') { i += 1; continue; }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Parse JSONC text.
 * @param text - JSONC source.
 * @returns The parsed value; throws a SyntaxError as `JSON.parse` does.
 */
export function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsonc(text));
}
