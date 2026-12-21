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
import type { DiffLine, FileDiff } from '../facts/edits.js';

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
  if (/^\.golangci\.(json|toml|ya?ml)$/.test(name)) return 'golangci';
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
 * The block keys enclosing line `index` (0-based) of a YAML file, innermost
 * first: each earlier `key:` line indented less than everything since.
 * @param lines - The file's lines.
 * @param index - The line.
 * @returns The keys.
 */
function yamlKeys(lines: readonly string[], index: number): string[] {
  const keys: string[] = [];
  let indent = lines[index].search(/\S/);
  for (let i = index - 1; i >= 0 && indent > 0; i--) {
    const at = lines[i].search(/\S/);
    const key = /^\s*(?:-\s+)?([\w.-]+):\s*(#.*)?$/.exec(lines[i]);
    if (at >= 0 && at < indent && key) {
      keys.push(key[1]);
      indent = at;
    }
  }
  return keys;
}

/**
 * golangci-lint YAML weakenings: a linter added to a `disable` list (block or
 * flow), v1 `disable-all: true`, v2 `default: none`. Each turns off linters the
 * config ran before the edit (golangci-lint configuration reference).
 * @param diff - The file's removed and added lines.
 * @param lines - The file's lines after the edit.
 * @returns The weakenings.
 */
function golangciYaml(diff: FileDiff, lines: readonly string[]): ConfigWeakening[] {
  const removed = diff.removed.map((r) => r.text.trim());
  const out: ConfigWeakening[] = [];
  for (const added of diff.added) {
    const text = added.text.trim();
    const item = /^-\s*["']?([\w./*-]+)["']?\s*(#.*)?$/.exec(text);
    if (item && yamlKeys(lines, added.line - 1)[0] === 'disable' && !removed.includes(text)) {
      out.push({ kind: 'ignore', line: added.line, key: 'disable', to: item[1] });
    }
    const flow = /^disable:\s*\[([^\]]*)\]/.exec(text);
    if (flow) {
      const was = new Set(removed.flatMap((r) => /^disable:\s*\[([^\]]*)\]/.exec(r)?.[1].split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')) ?? []));
      for (const name of flow[1].split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean)) {
        if (!was.has(name)) out.push({ kind: 'ignore', line: added.line, key: 'disable', to: name });
      }
    }
    const setting = /^(disable-all|default):\s*["']?(\w+)["']?\s*(#.*)?$/.exec(text);
    const turnsOff = setting && ((setting[1] === 'disable-all' && setting[2] === 'true') || (setting[1] === 'default' && setting[2] === 'none'));
    if (setting && turnsOff && yamlKeys(lines, added.line - 1)[0] === 'linters') {
      const from = removed.map((r) => new RegExp(`^${setting[1]}:\\s*["']?(\\w+)`).exec(r)?.[1]).find(Boolean);
      if (from !== setting[2]) out.push({ kind: 'lint-rule', line: added.line, key: `linters.${setting[1]}`, from, to: setting[2] });
    }
  }
  return out;
}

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
  if (kind === 'golangci' && /\.ya?ml$/.test(diff.file)) return golangciYaml(diff, lines);
  const removedText = new Set(diff.removed.map((r) => r.text.trim().replace(/,$/, '')));
  const out: ConfigWeakening[] = [];
  for (const added of diff.added) {
    if (removedText.has(added.text.trim().replace(/,$/, ''))) continue;
    for (const p of pairs(added.text)) {
      const found = pairWeakening(kind, diff, p, enclosingKeys(lines, added.line - 1, p.at), added.line);
      if (found) out.push(found);
    }
    out.push(...ignoreWeakenings(kind, added, lines));
  }
  return out;
}

/**
 * The weakening one `key: value` pair on an added line makes, if any.
 * @param kind - The config's kind.
 * @param diff - The config's diff, for the value before the edit.
 * @param p - The pair.
 * @param keys - The keys enclosing it, innermost first.
 * @param line - The added line.
 * @returns The weakening, or undefined.
 */
function pairWeakening(kind: ConfigKind, diff: FileDiff, p: { key: string; value: string }, keys: string[], line: number): ConfigWeakening | undefined {
  const from = before(diff.removed, p.key, line);
  if (kind === 'tsconfig' && STRICT_FLAGS.has(p.key) && p.value === 'false' && from !== 'false') {
    return { kind: 'type-check', line, key: p.key, from, to: p.value };
  }
  if ((kind === 'eslint' || kind === 'biome' || kind === 'package') && keys.includes('rules') && OFF.has(p.value) && (from === undefined || !OFF.has(from))) {
    return { kind: 'lint-rule', line, key: p.key, from, to: p.value };
  }
  if (kind === 'biome' && p.key === 'recommended' && p.value === 'false' && from !== 'false') {
    return { kind: 'lint-rule', line, key: [...keys].reverse().join('.') + '.recommended', from, to: p.value };
  }
  const lowered = THRESHOLD_KEYS.has(p.key) && /^-?\d/.test(p.value) && from !== undefined && /^-?\d/.test(from) && Number(p.value) < Number(from);
  const underThresholds = keys.some((k) => /^(thresholds|coverageThreshold|global)$/.test(k)) || /^\.(nyc|c8)rc/.test(path.basename(diff.file));
  if (lowered && (kind === 'coverage' || kind === 'package') && underThresholds) {
    return { kind: 'coverage', line, key: [...keys].reverse().filter((k) => k !== 'default' && !k.includes('.')).concat(p.key).join('.'), from, to: p.value };
  }
  return undefined;
}

/** Whether an ignore-list owner key applies to this config kind for `value`. */
function ignoreApplies(kind: ConfigKind, owner: string, value: string, keys: readonly string[]): boolean {
  if (!IGNORE_KEYS.has(owner) || NON_SOURCE.test(value)) return false;
  // tsconfig `exclude` scopes the compilation (build output, tests checked by their own config), not a checker's skip list.
  if (kind === 'tsconfig') return false;
  if (owner === 'disable') return kind === 'golangci';
  if (owner === 'includes') return kind === 'biome' && value.startsWith('!');
  if (owner === 'coveragePathIgnorePatterns') return kind === 'coverage' || kind === 'package';
  if (owner === 'exclude') return keys.includes('coverage');
  return true;
}

/**
 * A path or linter name added to an ignore list: a quoted element whose list is keyed by an ignore key.
 * @param kind - The config's kind.
 * @param added - The added line.
 * @param lines - The config's lines after the edit.
 * @returns The weakenings on that line.
 */
function ignoreWeakenings(kind: ConfigKind, added: { line: number; text: string }, lines: readonly string[]): ConfigWeakening[] {
  const out: ConfigWeakening[] = [];
  for (const m of added.text.matchAll(/(["'])([^"']+)\1/g)) {
    const value = m[2];
    const keys = enclosingKeys(lines, added.line - 1, m.index ?? 0);
    const owner = keys[0];
    if (!owner || !ignoreApplies(kind, owner, value, keys)) continue;
    // A key's own name in a `key: value` pair is not a list element.
    if (new RegExp(`^\\s*${m[1]}${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${m[1]}\\s*:`).test(added.text.slice(m.index ?? 0))) continue;
    out.push({ kind: 'ignore', line: added.line, key: owner, to: value });
  }
  return out;
}
