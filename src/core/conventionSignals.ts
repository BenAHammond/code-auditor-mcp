/**
 * Pure convention signals: a name's casing, whether it uses non-Latin letters, and
 * the calls a function makes toward a usage pair (its own and its same-directory
 * helpers').
 */

import { parentDirectory } from './paths.js';

/** Detect whether a string contains non-Latin-script characters (Spec 21 R5.4). @param name The string to inspect. @returns True when the string contains non-Latin-script characters. */
export function hasNonLatinChars(name: string): boolean {
  // Latin script covers Basic Latin (U+0000–U+007F), Latin-1 Supplement
  // (U+0080–U+00FF), and Latin Extended-A/B (U+0100–U+024F). Allow digits,
  // underscores, and dollar signs as well.
  for (const ch of name) {
    const cp = ch.codePointAt(0) ?? 0; // a for-of character always has a code point
    // Digits, underscore, dollar sign
    if (ch >= '0' && ch <= '9') continue;
    if (ch === '_' || ch === '$') continue;
    // Latin ranges
    if (cp >= 0x0041 && cp <= 0x005A) continue; // A–Z
    if (cp >= 0x0061 && cp <= 0x007A) continue; // a–z
    if (cp >= 0x00C0 && cp <= 0x024F) continue; // Latin-1 Supplement + Extended
    // Any character outside Latin ranges → non-Latin
    return true;
  }
  return false;
}

/**
 * The casing conventions, as the regex each one's names match, in the order a
 * name is classified: the first that matches names it (`DEBUG` is UPPER_SNAKE,
 * not PascalCase; `url` is camelCase). A word after a separator may start with
 * a digit (`MAX_2X`, `grid-2x`). The one casing table: mining classifies names
 * by it, and a proposed naming rule enforces the same regex.
 */
export const CASING_PATTERNS: ReadonlyArray<readonly [name: string, regex: string]> = [
  ['UPPER_SNAKE', '^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$'],
  ['PascalCase', '^[A-Z][a-zA-Z0-9]*$'],
  ['camelCase', '^[a-z][a-zA-Z0-9]*$'],
  ['snake_case', '^[a-z][a-z0-9]*(_[a-z0-9]+)*$'],
  ['kebab-case', '^[a-z][a-z0-9]*(-[a-z0-9]+)*$'],
];

const CASING_TESTS = CASING_PATTERNS.map(([name, regex]) => [name, new RegExp(regex)] as const);

/** Classify a symbol name into a casing convention. Returns null for
 *  non-Latin or unclassifiable names.
 *  @param name The symbol name to classify.
 *  @returns The casing convention name, or null when unclassifiable. */
export function detectCase(name: string): string | null {
  if (!name || hasNonLatinChars(name)) return null;
  return CASING_TESTS.find(([, re]) => re.test(name))?.[0] ?? null;
}

/** A name rewritten in a casing convention detectCase names (`loadUser`, `PascalCase` → `LoadUser`).
 *  @param name The name to rewrite.
 *  @param pattern A convention detectCase returns.
 *  @returns The name in that convention; the name itself for an unknown convention. */
export function recase(name: string, pattern: string): string {
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[\s_-]+/).filter(Boolean).map((w) => w.toLowerCase());
  const cap = (w: string): string => w.charAt(0).toUpperCase() + w.slice(1);
  switch (pattern) {
    case 'camelCase': return words.map((w, i) => (i === 0 ? w : cap(w))).join('');
    case 'PascalCase': return words.map(cap).join('');
    case 'snake_case': return words.join('_');
    case 'kebab-case': return words.join('-');
    case 'UPPER_SNAKE': return words.join('_').toUpperCase();
    default: return name;
  }
}

/** How many calls deep a companion call may sit and still count as made. */
const COMPANION_DEPTH = 3;

/**
 * The calls a function makes for the purposes of a usage pair with a given
 * antecedent: its direct calls, plus those of the functions it calls that are
 * declared in its own directory (a Go package spans files; a TS helper sits
 * beside its caller), up to {@link COMPANION_DEPTH} levels down — except
 * through the antecedent itself. A caller that hands `Commit` to `finish(tx)`
 * has made the `Begin`/`Commit` pair; every caller of `writeJSON` reaching
 * `w.WriteHeader` *inside* `writeJSON` is not a convention its callers follow.
 * The rule reads this to decide whether a caller made a mined pair; mining
 * itself counts direct calls only.
 *
 * @param funcs - The functions, by id, name and file.
 * @param direct - Each function's direct callee names, by id.
 * @returns `(id, antecedent)` → the callee names that function makes.
 */
export function companionCalls(
  funcs: ReadonlyArray<{ id: number; name: string; file_path: string }>,
  direct: ReadonlyMap<number, ReadonlySet<string>>,
): (id: number, antecedent: string) => ReadonlySet<string> {
  const fileOf = new Map<number, string>();
  const byDirName = new Map<string, number[]>();
  const last = (name: string): string => name.split('.').pop() ?? name;
  const keyOf = (file: string, name: string): string => `${parentDirectory(file)}\0${last(name)}`;
  for (const f of funcs) {
    fileOf.set(f.id, f.file_path);
    const key = keyOf(f.file_path, f.name);
    const ids = byDirName.get(key);
    if (ids) ids.push(f.id);
    else byDirName.set(key, [f.id]);
  }
  const memo = new Map<string, ReadonlySet<string>>();
  return (id, antecedent) => {
    const key = `${id}\0${antecedent}`;
    const known = memo.get(key);
    if (known) return known;
    const out = new Set<string>();
    // The shallowest level each function was expanded at; a deeper visit adds nothing new.
    const seenAt = new Map<number, number>();
    const visit = (fid: number, level: number): void => {
      const prior = seenAt.get(fid);
      if (prior !== undefined && prior <= level) return;
      seenAt.set(fid, level);
      const calls = direct.get(fid) ?? new Set<string>();
      for (const c of calls) out.add(c);
      const file = fileOf.get(fid);
      if (file === undefined || level >= COMPANION_DEPTH) return;
      for (const callee of calls) {
        if (last(callee) === last(antecedent)) continue;
        for (const h of byDirName.get(keyOf(file, callee)) ?? []) {
          if (h !== id) visit(h, level + 1);
        }
      }
    };
    visit(id, 0);
    memo.set(key, out);
    return out;
  };
}
