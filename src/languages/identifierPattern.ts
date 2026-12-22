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
        } else if (!WORD.test(c) && c !== '.' && c !== '-') {
          return false;
        } else if (c === '-' && body[i - 1] !== '[' && body[i + 1] !== ']' && !rangeIsIdentifierText(body[i - 1], body[i + 1])) {
          return false; // `[0-z]` also spans `;`, `\\` and the backtick
        }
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
    } else if (!WORD.test(ch) && !'*+?:-'.includes(ch)) {
      return false;
    }
  }
  // Two hyphens in a row start a SQL comment, so a pattern that can match
  // `--` lets the rest of the statement be dropped.
  return !shapeOf(body).doubleDash;
}

/** Every character of a class range is identifier text (`a-z`, not `0-z`). */
function rangeIsIdentifierText(from: string, to: string): boolean {
  for (let code = from.charCodeAt(0); code <= to.charCodeAt(0); code++) {
    const c = String.fromCharCode(code);
    if (!WORD.test(c) && c !== '.' && c !== '-') return false;
  }
  return true;
}

/**
 * What a piece of a pattern can match, as far as hyphens go: whether it can
 * start or end with `-`, match nothing, or already match `--` inside it.
 */
interface DashShape {
  readonly first: boolean;
  readonly last: boolean;
  readonly empty: boolean;
  readonly doubleDash: boolean;
}

const NOTHING: DashShape = { first: false, last: false, empty: true, doubleDash: false };

/** `a` then `b`: a hyphen ending `a` meets one starting `b` unless something lies between. */
function sequence(a: DashShape, b: DashShape): DashShape {
  return {
    first: a.first || (a.empty && b.first),
    last: b.last || (b.empty && a.last),
    empty: a.empty && b.empty,
    doubleDash: a.doubleDash || b.doubleDash || (a.last && b.first),
  };
}

/** Either side of an alternation. */
function either(a: DashShape, b: DashShape): DashShape {
  return { first: a.first || b.first, last: a.last || b.last, empty: a.empty || b.empty, doubleDash: a.doubleDash || b.doubleDash };
}

/** A piece matched `min` to `max` times (`max` Infinity for `*`, `+`, `{n,}`). */
function repeated(s: DashShape, min: number, max: number): DashShape {
  const twice = max >= 2 ? sequence(s, s) : s;
  return { ...twice, first: s.first, last: s.last, empty: s.empty || min === 0 };
}

/**
 * The hyphen shape of a pattern body that {@link admitsOnlyIdentifierText}'s
 * scan accepted: groups, alternations inside them, classes, escapes, quoted
 * identifiers and literals, each with an optional quantifier.
 *
 * @param body The pattern between its anchors.
 * @returns What the body can match, as far as hyphens go.
 */
function shapeOf(body: string): DashShape {
  let i = 0;
  const alternation = (): DashShape => {
    let shape = sequenceUntilBar();
    while (body[i] === '|') {
      i++;
      shape = either(shape, sequenceUntilBar());
    }
    return shape;
  };
  const sequenceUntilBar = (): DashShape => {
    let shape = NOTHING;
    while (i < body.length && body[i] !== '|' && body[i] !== ')') shape = sequence(shape, quantified(atom()));
    return shape;
  };
  const atom = (): DashShape => {
    const ch = body[i];
    if (ch === '(') {
      i += body[i + 1] === '?' ? 3 : 1;
      const inner = alternation();
      i++; // `)`
      return inner;
    }
    if (ch === '[') {
      const close = body.indexOf(']', i + 2);
      const dash = classAdmitsDash(body.slice(i + 1, close));
      i = close + 1;
      return { first: dash, last: dash, empty: false, doubleDash: false };
    }
    if (ch === '\\') {
      const dash = body[i + 1] === '-';
      i += 2;
      return { first: dash, last: dash, empty: false, doubleDash: false };
    }
    if (IDENTIFIER_QUOTES.has(ch)) {
      i = delimitedIdentifierEnd(body, i) + 1; // a quoted identifier: `--` inside quotes is not a comment
      return { first: false, last: false, empty: false, doubleDash: false };
    }
    i++;
    return { first: ch === '-', last: ch === '-', empty: false, doubleDash: false };
  };
  const quantified = (s: DashShape): DashShape => {
    const q = body[i];
    let shape = s;
    if (q === '*' || q === '+' || q === '?') {
      i++;
      shape = repeated(s, q === '+' ? 1 : 0, q === '?' ? 1 : Infinity);
    } else if (q === '{') {
      const close = body.indexOf('}', i);
      const [lo, hi] = body.slice(i + 1, close).split(',');
      const min = Number(lo);
      const max = hi === undefined ? min : hi === '' ? Infinity : Number(hi);
      i = close + 1;
      shape = repeated(s, min, max);
    }
    if (body[i] === '?') i++; // lazy
    return shape;
  };
  return alternation();
}

/** Does a class body (between `[` and `]`) admit a literal `-`? */
function classAdmitsDash(cls: string): boolean {
  for (let i = 0; i < cls.length; i++) {
    const c = cls[i];
    if (c === '\\') {
      if (cls[++i] === '-') return true;
    } else if (c === '-') {
      const range = i > 0 && i < cls.length - 1;
      if (!range || (cls[i - 1] <= '-' && '-' <= cls[i + 1])) return true;
    }
  }
  return false;
}
