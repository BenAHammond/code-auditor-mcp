/**
 * When a value has passed a check against a regular expression, can it still
 * carry SQL? Not when the pattern is anchored at both ends and admits only
 * identifier text. Language-neutral: Go's `regexp` (RE2) and JavaScript's
 * RegExp read this subset the same way.
 */

/** Characters an identifier-only pattern may write literally. */
const WORD = /[A-Za-z0-9_$]/;
/** Escapes that stand for identifier characters (`\d`, `\w`, `\.`, …). */
const IDENTIFIER_ESCAPES = new Set(['d', 'w', '.', '$', '_', '-']);

/**
 * Does an anchored pattern (`^…$`) admit only identifier text: letters,
 * digits, `_`, `$` and `.`, in classes, groups and alternations inside a
 * group, with quantifiers? A quote, a separator, whitespace, an unescaped `.`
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
