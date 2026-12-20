/**
 * JSON with comments (JSONC), as tsconfig.json and wrangler.jsonc are written:
 * `//` and `/* *‍/` comments and trailing commas before `}` or `]`, all outside
 * double-quoted strings.
 */

/** Blank out a span, keeping its newlines, so every later offset, line and
 *  column still points where it did in the original text. */
function blank(span: string): string {
  return span.replace(/[^\n]/g, ' ');
}

/**
 * The text with JSONC's comments and trailing commas blanked out (replaced by
 * spaces, newlines kept), leaving strings untouched, so `JSON.parse` accepts
 * it and a parse error's position still points at the original line.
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
      const start = i;
      while (i < n && text[i] !== '\n') i += 1;
      out += blank(text.slice(start, i));
      continue;
    }
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i = Math.min(i + 2, n);
      out += blank(text.slice(start, i));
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
      if (text[j] === '}' || text[j] === ']') { out += ' '; i += 1; continue; }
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

/** JSON files whose own tool documents that it reads them as JSONC (comments
 *  and trailing commas allowed): TypeScript (`tsconfig*.json`, `jsconfig*.json`),
 *  VS Code (`.vscode/*.json`), Dev Containers, Turborepo, Biome, Deno, ESLint's
 *  `.eslintrc.json`, Babel's `.babelrc.json`, API Extractor and TSDoc. */
const JSONC_FILE = /^(?:(?:tsconfig|jsconfig)(?:\..+)?\.json|\.?devcontainer\.json|turbo\.json|biome\.json|deno\.json|\.eslintrc\.json|\.babelrc(?:\.json)?|api-extractor\.json|tsdoc\.json)$/;

/**
 * Is this JSON file read as JSONC by the tool that owns it?
 *
 * @param filePath - A path; its base name and parent directory decide.
 * @returns True when comments and trailing commas are legal in it.
 */
export function isJsoncFile(filePath: string): boolean {
  const parts = filePath.split(/[\\/]/);
  const base = parts[parts.length - 1] ?? '';
  return JSONC_FILE.test(base) || (parts[parts.length - 2] === '.vscode' && base.endsWith('.json'));
}

/** Where and why a JSON text failed to parse. */
export interface JsonParseError {
  /** The parser's reason, without its position suffix. */
  reason: string;
  /** 1-based line of the failure. */
  line: number;
  /** 1-based column of the failure. */
  column: number;
}

/**
 * Parse JSON (or JSONC, for a file whose tool reads JSONC), returning the value
 * or where it failed. Offsets survive the JSONC strip, so the position is the
 * original file's.
 *
 * @param text - The file's text.
 * @param jsonc - Whether comments and trailing commas are legal.
 * @returns The value, or the parse error.
 */
export function parseJsonText(text: string, jsonc: boolean): { value: unknown } | { error: JsonParseError } {
  const source = jsonc ? stripJsonc(text) : text;
  if (source.trim() === '') return { error: { reason: 'the file is empty', line: 1, column: 1 } };
  try {
    return { value: JSON.parse(source) };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const at = /position (\d+)/.exec(message);
    const offset = at ? Number(at[1]) : source.length;
    const before = text.slice(0, offset).split('\n');
    return {
      error: {
        reason: message.replace(/\s*(?:in JSON )?at position \d+.*$/s, '').replace(/^Unexpected/, 'unexpected'),
        line: before.length,
        column: (before[before.length - 1]?.length ?? 0) + 1,
      },
    };
  }
}
