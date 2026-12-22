/**
 * When a value has passed a check against a regular expression, can it still
 * carry SQL? Not when the pattern is anchored at both ends and admits only
 * identifier text. Language-neutral: Go's `regexp` (RE2) and JavaScript's
 * RegExp read this subset the same way.
 */

/**
 * Characters that may not appear in text spliced unquoted into SQL when the
 * text is built from repeated pieces: a quote or backslash ends or escapes a
 * literal, whitespace or `;` ends a token or statement, and `#`, `-` and `*`
 * form a comment marker alone or doubled (`#`, `--`, `/*`).
 */
const SPLICE_HAZARD = /['"`\\\s;#*-]/;

/**
 * The first character in `text` that could end, escape or comment out SQL
 * when pieces of it are written next to each other; null when there is none.
 *
 * @param text The characters a value can be built from.
 * @returns The offending character, or null.
 */
export function spliceHazardIn(text: string): string | null {
  return SPLICE_HAZARD.exec(text)?.[0] ?? null;
}

/** Characters an identifier-only pattern may write literally. */
const WORD = /[A-Za-z0-9_$]/;
/** Escapes that stand for identifier characters (`\d`, `\w`, `\.`, …). */
const IDENTIFIER_ESCAPES = new Set(['d', 'w', '.', '$', '_', '-']);
/** Characters that delimit a quoted identifier (`"orders"`, `` `orders` ``). */
const IDENTIFIER_QUOTES = new Set(['"', '`']);

/**
 * The end of a delimited identifier starting at `start` (`"[^"\\]+"`), or -1.
 * Whatever matches is a quote, then text with neither that quote nor a
 * backslash, then the quote: it cannot end the identifier early, and no
 * dialect's backslash escape can hide its closing quote (MySQL reads `"` as
 * a string delimiter, where a backslash escapes).
 *
 * @param body The pattern body.
 * @param start The index of the opening quote.
 * @returns The index of the closing quote, or -1 when this is not that shape.
 */
function delimitedIdentifierEnd(body: string, start: number): number {
  const quote = body[start];
  if (!body.startsWith('[^', start + 1)) return -1;
  const close = body.indexOf(']', start + 3);
  if (close < 0) return -1;
  const excluded = body.slice(start + 3, close);
  if (!excluded.includes(quote) || !excluded.includes('\\\\')) return -1;
  let i = close + 1;
  if (body[i] === '+' || body[i] === '*') i++;
  else if (body[i] === '{') i = body.indexOf('}', i) + 1;
  return i > close && body[i] === quote ? i : -1;
}

/**
 * Does an anchored pattern (`^…$`) admit only identifier text: letters,
 * digits, `_`, `$` and `.`, in classes, groups and alternations inside a
 * group, with quantifiers, or a delimited identifier whose body excludes its
 * quote and the backslash (`"[^"\\]+"`)? Any other quote, a separator, whitespace, an unescaped `.`
 * (any character), a negated class, an inline flag (`(?m)` makes `^`/`$`
 * match per line) or a top-level `|` (which leaves a side unanchored) could
 * let SQL through, so any of them fails it.
 *
 * @param pattern The regular expression's source.
 * @param flags Its flags (JavaScript); `m` anchors per line, so it fails.
 * @returns True only for an anchored, identifier-only pattern.
 */
export function admitsOnlyIdentifierText(pattern: string, flags = ''): boolean {
  if (flags.includes('m')) return false;
  if (!pattern.startsWith('^') || !pattern.endsWith('$') || pattern.endsWith('\\$')) return false;
  const body = pattern.slice(1, -1);
  let quantifier = false;
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '(') {
      depth++;
      // Only a non-capturing group may follow `(?`; anything else is a flag.
      if (body[i + 1] === '?' && body[i + 2] !== ':') return false;
    } else if (ch === ')') {
      depth--;
    } else if (ch === '|') {
      if (depth === 0) return false;
    } else if (ch === '\\') {
      if (!IDENTIFIER_ESCAPES.has(body[++i] ?? '')) return false;
    } else if (ch === '[') {
      if (body[i + 1] === '^') return false;
      for (i++; i < body.length && body[i] !== ']'; i++) {
        const c = body[i];
        if (c === '\\') {
          if (!IDENTIFIER_ESCAPES.has(body[++i] ?? '')) return false;
        } else if (!WORD.test(c) && c !== '.' && c !== '-') return false;
      }
      if (body[i] !== ']') return false;
    } else if (IDENTIFIER_QUOTES.has(ch)) {
      const end = delimitedIdentifierEnd(body, i);
      if (end < 0) return false;
      i = end;
    } else if (ch === '{') {
      quantifier = true;
    } else if (ch === '}') {
      quantifier = false;
    } else if (ch === ',') {
      if (!quantifier) return false;
    } else if (!WORD.test(ch) && !'*+?:'.includes(ch)) {
      return false;
    }
  }
  return true;
}
