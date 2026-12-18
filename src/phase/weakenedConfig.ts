/**
 * An edit that weakens a check's own configuration: a type-checker strictness
 * flag turned off in tsconfig, a lint rule set to "off" in an ESLint or Biome
 * config, a path added to a checker's ignore list, or a coverage threshold
 * lowered in a Vitest, Jest or nyc config. The checker itself stays silent
 * after such an edit; the code it would have flagged passes.
 *
 * Read from the edit's diff, line by line, never by parsing the config: a
 * tsconfig is JSONC, an ESLint flat config is a program, a golangci config is
 * YAML or TOML. A config the edit creates is not judged: it sets values, and
 * weakening needs one before the edit. A changed line's enclosing key (`rules`, `thresholds`,
 * `ignores`) is read from the file's text after the edit by bracket depth.
 */
import * as path from 'node:path';
import type { DiffLine, FileDiff } from '../editLines.js';

/** Which checker a config file configures. */
export type ConfigKind = 'tsconfig' | 'eslint' | 'biome' | 'golangci' | 'coverage' | 'package' | 'runner';

/** One weakening in a config file's diff. */
export interface ConfigWeakening {
  kind: 'type-check' | 'lint-rule' | 'ignore' | 'coverage';
  /** The changed line on the new side. */
  line: number;
  /** The flag, rule, path or threshold key. */
  key: string;
  /** The value before the edit, when the edit replaced one. */
  from?: string;
  /** The value after the edit. */
  to: string;
}

/**
 * The checker a file configures, by its name; undefined for any other file.
 * @param file - The file's path.
 * @returns The config kind.
 */
export function configKind(file: string): ConfigKind | undefined {
  const name = path.basename(file);
  if (/^[tj]sconfig(\..+)?\.json$/.test(name)) return 'tsconfig';
  if (/^eslint\.config\.[cm]?[jt]s$|^\.eslintrc(\.(json|js|cjs))?$/.test(name)) return 'eslint';
  if (/^biome\.jsonc?$/.test(name)) return 'biome';
  if (/^\.golangci\.(json|toml)$/.test(name)) return 'golangci';
  if (/^(vitest|vite|jest)\.config\.[cm]?[jt]s$|^vitest\.workspace\.[cm]?[jt]s$|^\.nycrc(\.json)?$|^\.c8rc(\.json)?$/.test(name)) return 'coverage';
  if (name === 'package.json') return 'package';
  // A runner config read for its timeouts and retries (flaky-mask), not for a checker.
  if (/^playwright\.config\.[cm]?[jt]s$|^\.mocharc(\.(json|js|cjs|ya?ml))?$/.test(name)) return 'runner';
  return undefined;
}

/** The tsconfig compiler options whose `false` turns a check off (TSConfig reference, "Type Checking"). */
const STRICT_FLAGS = new Set([
  'strict', 'noImplicitAny', 'strictNullChecks', 'strictFunctionTypes', 'strictBindCallApply',
  'strictPropertyInitialization', 'strictBuiltinIteratorReturn', 'noImplicitThis', 'useUnknownInCatchVariables',
  'alwaysStrict', 'noImplicitReturns', 'noImplicitOverride', 'noFallthroughCasesInSwitch', 'noUncheckedIndexedAccess',
  'exactOptionalPropertyTypes', 'noPropertyAccessFromIndexSignature', 'noUnusedLocals', 'noUnusedParameters',
  'checkJs', 'noEmitOnError',
]);

/** Keys whose array lists paths a checker skips. */
const IGNORE_KEYS = new Set(['ignores', 'ignorePatterns', 'exclude', 'ignore', 'includes', 'exclude-dirs', 'exclude-files', 'skip-dirs', 'skip-files', 'disable', 'coveragePathIgnorePatterns']);

/** Paths that hold no source: a checker skipping them hides nothing an edit wrote. */
const NON_SOURCE = /^(\*\*\/)?(node_modules|dist|build|out|coverage|\.next|\.turbo|\.cache|vendor)(\/\*\*)?\/?$/;

/** Coverage threshold keys (Vitest `coverage.thresholds`, Jest `coverageThreshold`, nyc/c8). */
const THRESHOLD_KEYS = new Set(['lines', 'branches', 'functions', 'statements']);

const KEY_VALUE = /["']?([@\w./-]+)["']?\s*[:=]\s*(\[\s*)?("[^"]*"|'[^']*'|-?\d+(?:\.\d+)?|true|false)/g;

/** The keys and values one line sets, in order. */
function pairs(text: string): Array<{ key: string; value: string; at: number }> {
  return [...text.matchAll(KEY_VALUE)].map((m) => ({ key: m[1], value: m[3].replace(/^["']|["']$/g, ''), at: m.index ?? 0 }));
}

/**
 * The keys enclosing line `index` (0-based) of `lines`, innermost first: each
 * `key: {` / `"key": [` / `key = [` whose bracket is still open at that line.
 * Text on the line itself before `column` counts, so `rules: { a: 'off' }`
 * encloses `a` in `rules`.
 */
function enclosingKeys(lines: readonly string[], index: number, column: number): string[] {
  const keys: string[] = [];
  let depth = 0;
  for (let i = index; i >= 0; i--) {
    const text = i === index ? lines[i].slice(0, column) : lines[i];
    for (let c = text.length - 1; c >= 0; c--) {
      const ch = text[c];
      if (ch === '}' || ch === ']' || ch === ')') depth++;
      else if (ch === '{' || ch === '[' || ch === '(') {
        if (depth > 0) depth--;
        else {
          const key = /["']?([@\w.-]+)["']?\s*[:=]\s*(?:\w+\()?\s*$/.exec(text.slice(0, c));
          if (key) keys.push(key[1]);
        }
      }
    }
    // A TOML table header (`[linters]`) opens a section for the lines below it.
    const table = /^\s*\[([\w.-]+)\]\s*$/.exec(lines[i]);
    if (table && i < index) keys.push(...table[1].split('.').reverse());
  }
  return keys;
}

/** The value a removed line gave `key`, nearest to `line`. */
function before(removed: readonly DiffLine[], key: string, line: number): string | undefined {
  let best: { value: string; distance: number } | undefined;
  for (const r of removed) {
    for (const p of pairs(r.text)) {
      if (p.key !== key) continue;
      const distance = Math.abs(r.line - line);
      if (!best || distance < best.distance) best = { value: p.value, distance };
    }
  }
  return best?.value;
}

const OFF = new Set(['off', '0']);

/**
 * Every weakening in one config file's diff.
 * @param diff - The file's removed and added lines.
 * @param after - The file's text after the edit.
 * @returns The weakenings, in line order.
 */
export function findConfigWeakenings(diff: FileDiff, after: string): ConfigWeakening[] {
  const kind = configKind(diff.file);
  if (!kind) return [];
  const lines = after.split('\n');
  // A config the edit creates sets its values; "weakens" needs a value before the edit.
  if (diff.removed.length === 0 && diff.added.length >= lines.filter((l, i) => l !== '' || i < lines.length - 1).length) return [];
  const removedText = new Set(diff.removed.map((r) => r.text.trim().replace(/,$/, '')));
  const out: ConfigWeakening[] = [];
  for (const added of diff.added) {
    if (removedText.has(added.text.trim().replace(/,$/, ''))) continue;
    for (const p of pairs(added.text)) {
      const keys = enclosingKeys(lines, added.line - 1, p.at);
      const from = before(diff.removed, p.key, added.line);
      if (kind === 'tsconfig' && STRICT_FLAGS.has(p.key) && p.value === 'false' && from !== 'false') {
        out.push({ kind: 'type-check', line: added.line, key: p.key, from, to: p.value });
      } else if ((kind === 'eslint' || kind === 'biome' || kind === 'package') && keys.includes('rules') && OFF.has(p.value) && (from === undefined || !OFF.has(from))) {
        out.push({ kind: 'lint-rule', line: added.line, key: p.key, from, to: p.value });
      } else if (kind === 'biome' && p.key === 'recommended' && p.value === 'false' && from !== 'false') {
        out.push({ kind: 'lint-rule', line: added.line, key: [...keys].reverse().join('.') + '.recommended', from, to: p.value });
      } else if (THRESHOLD_KEYS.has(p.key) && /^-?\d/.test(p.value) && from !== undefined && /^-?\d/.test(from) && Number(p.value) < Number(from)
        && (kind === 'coverage' || kind === 'package') && (keys.some((k) => /^(thresholds|coverageThreshold|global)$/.test(k)) || /^\.(nyc|c8)rc/.test(path.basename(diff.file)))) {
        out.push({ kind: 'coverage', line: added.line, key: [...keys].reverse().filter((k) => k !== 'default' && !k.includes('.')).concat(p.key).join('.'), from, to: p.value });
      }
    }
    // A path or linter name added to an ignore list: a string element whose list is keyed by an ignore key.
    for (const m of added.text.matchAll(/(["'])([^"']+)\1/g)) {
      const value = m[2];
      const keys = enclosingKeys(lines, added.line - 1, m.index ?? 0);
      const owner = keys[0];
      if (!owner || !IGNORE_KEYS.has(owner) || NON_SOURCE.test(value)) continue;
      if (owner === 'disable' && kind !== 'golangci') continue;
      if (owner === 'includes' && !(kind === 'biome' && value.startsWith('!'))) continue;
      if (owner === 'coveragePathIgnorePatterns' && kind !== 'coverage' && kind !== 'package') continue;
      // tsconfig `exclude` scopes the compilation (build output, tests checked by their own config), not a checker's skip list.
      if (kind === 'tsconfig') continue;
      if (owner === 'exclude' && !keys.includes('coverage')) continue;
      // A key's own name in a `key: value` pair is not a list element.
      if (new RegExp(`^\\s*${m[1]}${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${m[1]}\\s*:`).test(added.text.slice(m.index ?? 0))) continue;
      out.push({ kind: 'ignore', line: added.line, key: owner, to: value });
    }
  }
  return out;
}
