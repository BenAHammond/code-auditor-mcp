/**
 * Spec 12 — Convention Mining
 *
 * Mines five domains of unwritten codebase conventions from the SQLite function
 * index. All mining runs on the existing `functions` and `function_calls` tables;
 * no new parsing infrastructure required.
 *
 * Domains:
 *   1. usage-pair    — calls that always co-occur (from function_calls table)
 *   2. import-form   — dominant import style per (source, directory)
 *   3. error-handling — dominant error-handling shape per directory
 *   4. export-shape  — dominant export style per directory
 *   5. naming        — dominant exported-symbol casing per directory
 */

import type { ExportKind } from '../invariants/types.js';
import { mineModuleBoundariesFromDb } from './boundaryMiner.js';
import { isMethodOfCallResult } from '../utils/dependencyExtractor.js';
import { methodsByReceiver, receiverPairKey } from './receiverPairs.js';
import type { DeferredRelease } from '../languages/go/goDeferredReleases.js';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import type { SqliteDatabase } from '../sqlite/types.js';
import type { Node as TreeSitterNode } from 'web-tree-sitter';
import type { Convention, ConventionMiningConfig } from '../types.js';
import type { ExportInfo } from '../languages/types.js';
import { dischargeKey } from '../languages/readers/callDischarges.js';
import { getParser, isInitialized } from '../languages/tree-sitter/parser.js';

// ─── Built-in / stdlib exclusion ──────────────────────────────────────────────

/**
 * Common built-in and standard-library method names excluded from usage-pair
 * mining (Spec 22 R5.2). Co-occurrence of universal methods is arithmetic, not
 * convention. The list is deliberately focused on JavaScript/TypeScript globals
 * that appear in every codebase; it does not attempt to be exhaustive.
 *
 * Antecedents must additionally be project-defined (resolvable in the function
 * index) — see mineUsagePairs.
 */
const BUILT_IN_CALLEES = new Set([
  // Array
  'map', 'filter', 'reduce', 'reduceRight', 'forEach', 'find', 'findIndex',
  'some', 'every', 'flat', 'flatMap', 'slice', 'splice', 'concat', 'push',
  'pop', 'shift', 'unshift', 'sort', 'reverse', 'includes', 'indexOf',
  'lastIndexOf', 'join', 'fill', 'copyWithin', 'keys', 'values', 'entries',
  'at', 'from', 'isArray', 'of',
  // String
  'trim', 'trimStart', 'trimEnd', 'toUpperCase', 'toLowerCase',
  'charAt', 'charCodeAt', 'codePointAt', 'startsWith', 'endsWith',
  'split', 'substring', 'substr', 'replace', 'replaceAll',
  'match', 'matchAll', 'search', 'padStart', 'padEnd', 'repeat',
  'localeCompare',
  // Object / utility
  'hasOwnProperty', 'toString', 'valueOf', 'toLocaleString',
  'assign', 'freeze', 'seal', 'create',
  'getPrototypeOf', 'setPrototypeOf',
  'getOwnPropertyDescriptor', 'getOwnPropertyNames', 'getOwnPropertySymbols',
  'defineProperty', 'defineProperties',
  // Math
  'abs', 'ceil', 'floor', 'round', 'max', 'min', 'sqrt', 'pow', 'random',
  'sign', 'trunc', 'log', 'log2', 'log10', 'exp', 'sin', 'cos', 'tan',
  // JSON
  'parse', 'stringify',
  // Promise
  'then', 'catch', 'finally', 'all', 'allSettled', 'race', 'any',
  'resolve', 'reject',
  // Console
  'log', 'error', 'warn', 'info', 'debug', 'trace', 'dir', 'table',
  'group', 'groupEnd', 'assert', 'clear', 'count', 'countReset',
  'time', 'timeEnd', 'timeLog',
  // Timers / globals
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite',
  'encodeURI', 'encodeURIComponent', 'decodeURI', 'decodeURIComponent',
  // Number / Boolean / RegExp
  'toFixed', 'toPrecision', 'toExponential',
  'exec', 'test',
  // Map / Set
  'has', 'get', 'set', 'delete', 'add', 'clear', 'size',
  // Error
  'captureStackTrace',
]);

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Escape regex special characters in a string. */
export function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Detect whether a string contains non-Latin-script characters (Spec 21 R5.4). @param name The string to inspect. @returns True when the string contains non-Latin-script characters. */
export function hasNonLatinChars(name: string): boolean {
  // Latin script covers Basic Latin (U+0000–U+007F), Latin-1 Supplement
  // (U+0080–U+00FF), and Latin Extended-A/B (U+0100–U+024F). Allow digits,
  // underscores, and dollar signs as well.
  for (const ch of name) {
    const cp = ch.codePointAt(0)!;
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

/** Classify a symbol name into a casing convention. Returns null for
 *  non-Latin, unclassifiable, or ambiguous names.
 *  @param name The symbol name to classify.
 *  @returns The casing convention name, or null when unclassifiable. */
export function detectCase(name: string): string | null {
  if (!name || name.length === 0) return null;
  if (hasNonLatinChars(name)) return null;

  // UPPER_SNAKE: all-uppercase with underscores (e.g. MAX_BUFFER_SIZE, DEBUG)
  if (/^[A-Z][A-Z0-9]*(_[A-Z][A-Z0-9]*)*$/.test(name)) return 'UPPER_SNAKE';

  // PascalCase: starts uppercase, no underscores or dashes (e.g. UserService)
  if (/^[A-Z][a-zA-Z0-9]*$/.test(name)) return 'PascalCase';

  // camelCase: starts lowercase, no underscores or dashes (e.g. useState)
  if (/^[a-z][a-zA-Z0-9]*$/.test(name)) return 'camelCase';

  // snake_case: all-lowercase with underscores (e.g. handle_click)
  if (/^[a-z][a-z0-9]*(_[a-z][a-z0-9]*)*$/.test(name)) return 'snake_case';

  // kebab-case: all-lowercase with dashes (e.g. user-service)
  if (/^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/.test(name)) return 'kebab-case';

  return null;
}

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
      const namedNames = namedPart
        ? namedPart[1]
            .split(',')
            .map((n) => n.trim().replace(/\s+as\s+\w+\s*$/, '').trim())
            .filter(Boolean)
        : [];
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
 * Parse the export form for a specific exported function from AST-extracted
 * export data. Returns null if the function isn't found in the export list.
 * @param functionName The function name to look up.
 * @param exports The AST-extracted export list.
 * @returns The export form, or null when the function is not in the list.
 */
export function detectExportForm(
  functionName: string,
  exports: ExportInfo[],
): 'default' | 'named' | null {
  const match = exports.find(e => e.name === functionName);
  if (!match) return null;
  return match.isDefault ? 'default' : 'named';
}

/**
 * Parse the export form from raw source text (regex-based fallback for mining
 * paths that don't have AST data available yet).
 */
function _detectExportFormFromSource(
  filePath: string,
  functionName: string,
  sourceCode: string,
): 'default' | 'named' | null {
  const content = sourceCode;

  const escaped = escapeRegex(functionName);

  // export default function Name / export default class Name / export default Name
  const defaultPatterns = [
    new RegExp(`export\\s+default\\s+(?:function|class|const|let|var)?\\s*${escaped}\\b`),
    new RegExp(`export\\s*\\{\\s*${escaped}\\s+as\\s+default\\s*\\}`),
    new RegExp(`export\\s+default\\s+\\{[^}]*\\b${escaped}\\b`), // export default { Name } (re-export)
  ];
  for (const pat of defaultPatterns) {
    if (pat.test(content)) return 'default';
  }

  // export function Name / export class Name / export const Name / export let Name / export var Name
  const namedDirect = new RegExp(`export\\s+(?:function|class|const|let|var)\\s+${escaped}\\b`);
  if (namedDirect.test(content)) return 'named';

  // export { Name } or export { Name as Alias }
  const namedList = new RegExp(`export\\s*\\{[^}]*\\b${escaped}\\b[^}]*\\}`);
  if (namedList.test(content)) return 'named';

  return null;
}

/**
 * Detect the error-handling shape used in a function body.
 *
 * Returns null when the body has no error handling (function excluded from the
 * corpus for mode computation), or when it exhibits *more than one* distinct
 * shape — a multi-shape body cleanly exemplifies no single convention and must
 * not bias the dominant-shape histogram either way.
 *
 * Detection is structural (tree-sitter AST), not a first-match regex over raw
 * text:
 *   - `try-catch`     — a `catch_clause` (a real try/catch, not `try`/`finally`)
 *   - `promise-catch` — a `.catch(...)` call
 *   - `if-err`        — an `if` whose condition is a bare error-presence check
 *                       (`if (err)`, `if (!err)`, `if (err != null)`), not type
 *                       narrowing (`err instanceof Error`) or member access
 *
 * A string/comment containing `try {` or `if (err)` no longer registers, and a
 * body that mixes two shapes is no longer collapsed to whichever the regex
 * happened to see first.
 * Go has no try/catch; its shapes are what an `if err != nil { … }` does with
 * the error (see `detectGoErrorHandlingShape`).
 * @param body The function body source (may be null/undefined).
 * @param language The body's language: `go`, or anything else for TypeScript/JavaScript.
 * @returns The detected error-handling shape, or null when none is present.
 */
export function detectErrorHandlingShape(body: string | undefined | null, language = 'typescript'): string | null {
  if (!body) return null;
  if (language === 'go') return detectGoErrorHandlingShape(body);

  // AST-level detection requires the tree-sitter runtime. In a pure-DB context
  // where it is not yet initialised we cannot honestly classify the body, so
  // return null rather than fall back to a text proxy.
  return withParsedBody('typescript', `async function __ca() ${body}`, tsErrorHandlingShape);
}

/** Parse `source` with the grammar for `lang`, hand the root to `read`, and
 *  free the tree: web-tree-sitter trees live in the WASM heap, which garbage
 *  collection never reclaims, and this runs once per function body. Null when
 *  the runtime is not initialised or the parse fails. */
function withParsedBody<T>(lang: 'typescript' | 'go', source: string, read: (root: TreeSitterNode) => T | null): T | null {
  if (!isInitialized()) return null;
  let tree: ReturnType<ReturnType<typeof getParser>['parse']> | undefined;
  try {
    tree = getParser(lang).parse(source);
    return tree ? read(tree.rootNode) : null;
  } catch {
    return null;
  } finally {
    tree?.delete();
  }
}

/** The TypeScript error-handling shape of a parsed body (see detectErrorHandlingShape). */
function tsErrorHandlingShape(root: TreeSitterNode): string | null {
  const shapes = new Set<string>();

  const walk = (node: TreeSitterNode): void => {
    switch (node.type) {
      case 'catch_clause':
        shapes.add('try-catch');
        break;
      case 'call_expression': {
        const callee = node.childForFieldName?.('function') ?? null;
        if (callee?.type === 'member_expression' && memberPropertyName(callee) === 'catch') {
          shapes.add('promise-catch');
        }
        break;
      }
      case 'if_statement': {
        if (conditionReferencesError(node)) shapes.add('if-err');
        break;
      }
    }
    for (const child of node.namedChildren) walk(child);
  };

  walk(root);

  if (shapes.size !== 1) return null; // no error handling, or ambiguous (multi-shape)
  return shapes.values().next().value ?? null;
}

/** The error-handling language of a file, for `detectErrorHandlingShape`. */
export function errorHandlingLanguageOf(file: string): string {
  return file.endsWith('.go') ? 'go' : 'typescript';
}

/**
 * The Go error-handling shape of a function body: what each `if err != nil { … }`
 * does with the error.
 *   - `propagate`   — returns it, unchanged (`return x, err`) or wrapped so
 *                     errors.Is/As still see it (`fmt.Errorf("…%w…", err)`,
 *                     `errors.Wrap/Wrapf/WithMessage(f)(err, …)`). Both are
 *                     idiomatic Go; neither is a deviation from the other.
 *   - `opaque-wrap` — returns a new error that formats it without `%w`
 *                     (`fmt.Errorf("…%v…", err)`), which breaks errors.Is/As
 *   - `panic`       — panics with it
 * Null when the body checks no error, or mixes shapes (same rule as TS).
 */
function detectGoErrorHandlingShape(body: string): string | null {
  return withParsedBody('go', `package p\nfunc __ca() ${body}`, goErrorHandlingShape);
}

/** The Go error-handling shape of a parsed body (see detectGoErrorHandlingShape). */
function goErrorHandlingShape(root: TreeSitterNode): string | null {
  const shapes = new Set<string>();
  const walk = (node: TreeSitterNode): void => {
    if (node.type === 'if_statement') {
      const errName = goCheckedErrorName(node.childForFieldName?.('condition') ?? null);
      const consequence = node.childForFieldName?.('consequence') ?? null;
      if (errName && consequence) {
        const shape = goErrorBlockShape(consequence, errName);
        if (shape) shapes.add(shape);
      }
    }
    for (const child of node.namedChildren) walk(child);
  };
  walk(root);
  if (shapes.size !== 1) return null;
  return shapes.values().next().value ?? null;
}

/** `err != nil` (either side order) → `err`; anything else → null. */
function goCheckedErrorName(cond: TreeSitterNode | null): string | null {
  if (!cond || cond.type !== 'binary_expression') return null;
  if (cond.childForFieldName?.('operator')?.text !== '!=') return null;
  const left = cond.childForFieldName?.('left') ?? null;
  const right = cond.childForFieldName?.('right') ?? null;
  if (left?.type === 'identifier' && right?.type === 'nil') return left.text;
  if (right?.type === 'identifier' && left?.type === 'nil') return right.text;
  return null;
}

/** What an `if err != nil` block does with `err` (its first such statement). */
function goErrorBlockShape(block: TreeSitterNode, errName: string): string | null {
  // tree-sitter-go wraps a block's statements in a `statement_list`.
  const statements = block.namedChildren.flatMap((c) => (c.type === 'statement_list' ? c.namedChildren : [c]));
  for (const stmt of statements) {
    if (stmt.type === 'return_statement') {
      const values = stmt.namedChildren.flatMap((c) => (c.type === 'expression_list' ? c.namedChildren : [c]));
      if (values.some((v) => isGoWrapCall(v, errName))) return 'propagate';
      if (values.some((v) => v.type === 'identifier' && v.text === errName)) return 'propagate';
      if (values.some((v) => isGoOpaqueWrap(v, errName))) return 'opaque-wrap';
      continue;
    }
    if (stmt.type === 'expression_statement') {
      const call = stmt.namedChildren[0];
      if (call?.type === 'call_expression' && call.childForFieldName?.('function')?.text === 'panic') return 'panic';
    }
  }
  return null;
}

/** `fmt.Errorf("…%w…", err)` or `errors.Wrap|Wrapf|WithMessage|WithMessagef(err, …)`. */
function isGoWrapCall(node: TreeSitterNode, errName: string): boolean {
  if (node.type !== 'call_expression') return false;
  const callee = node.childForFieldName?.('function')?.text ?? '';
  const args = node.childForFieldName?.('arguments')?.namedChildren ?? [];
  if (callee === 'fmt.Errorf') {
    return args.some((a) => /%w/.test(a.text)) && args.some((a) => a.type === 'identifier' && a.text === errName);
  }
  if (/^errors\.(Wrap|Wrapf|WithMessage|WithMessagef)$/.test(callee)) {
    return args[0]?.type === 'identifier' && args[0].text === errName;
  }
  return false;
}

/** `fmt.Errorf("…%v…", err)` (or `err.Error()`): the error formatted into a new
 *  one without `%w`, so callers can no longer match it. */
function isGoOpaqueWrap(node: TreeSitterNode, errName: string): boolean {
  if (node.type !== 'call_expression' || node.childForFieldName?.('function')?.text !== 'fmt.Errorf') return false;
  const args = node.childForFieldName?.('arguments')?.namedChildren ?? [];
  const passesErr = args.some((a) => (a.type === 'identifier' && a.text === errName) || a.text === `${errName}.Error()`);
  return passesErr && !args.some((a) => /%w/.test(a.text));
}

/** The `property` field of a `member_expression` (`a.catch` → `catch`). */
function memberPropertyName(node: TreeSitterNode): string | null {
  const prop = node.childForFieldName?.('property') ?? null;
  return prop?.text ?? null;
}

/** Whether an `if_statement`'s condition is a bare error-presence check.
 *
 *  Recognises `if (err)`, `if (!err)`, and nil comparisons `if (err != null)` /
 *  `if (err === undefined)`. Type narrowing (`err instanceof Error`), member
 *  access (`err.message`), and near-miss identifiers (`errorMessage`) are NOT
 *  presence checks and must not register as `if-err`.
 */
function conditionReferencesError(ifNode: TreeSitterNode): boolean {
  const cond = ifNode.childForFieldName?.('condition') ?? null;
  if (!cond) return false;
  return isErrorPresenceCheck(cond);
}

/** `err` or `error`, the only identifiers we treat as an error value. */
function isErrorIdentifier(n: TreeSitterNode | null): boolean {
  return n?.type === 'identifier' && (n.text === 'err' || n.text === 'error');
}

/** A `null` literal or `undefined` identifier — the "nothing" side of a check. */
function isNilNode(n: TreeSitterNode | null): boolean {
  if (!n) return false;
  return n.type === 'null' || (n.type === 'identifier' && n.text === 'undefined');
}

/** Strip `parenthesized_expression` down to the expression it wraps. */
function unwrapParens(n: TreeSitterNode): TreeSitterNode {
  while (n.type === 'parenthesized_expression') {
    const inner = n.namedChildren[0];
    if (!inner) break;
    n = inner;
  }
  return n;
}

/** Whether the (already-unwrapped) condition node is an error-presence check. */
function isErrorPresenceCheck(n: TreeSitterNode): boolean {
  n = unwrapParens(n);

  // `if (err)` / `if (error)`
  if (isErrorIdentifier(n)) return true;

  // `if (!err)` / `if (!error)`
  if (n.type === 'unary_expression') {
    const op = n.childForFieldName?.('operator') ?? null;
    if (op?.text !== '!') return false;
    const arg = n.childForFieldName?.('argument') ?? null;
    return arg ? isErrorPresenceCheck(arg) : false;
  }

  // `if (err != null)` / `if (err === undefined)` — a nil comparison. Excludes
  // `err instanceof Error` (type narrowing) and `err.code === 'X'` (member access).
  if (n.type === 'binary_expression') {
    const op = n.childForFieldName?.('operator') ?? null;
    const opText = op?.text;
    if (opText !== '==' && opText !== '!=' && opText !== '===' && opText !== '!==') {
      return false;
    }
    const left = n.childForFieldName?.('left') ?? null;
    const right = n.childForFieldName?.('right') ?? null;
    return (isErrorIdentifier(left) && isNilNode(right)) ||
           (isErrorIdentifier(right) && isNilNode(left));
  }

  return false;
}

/** Compute MD5 hash for change detection. */
function computeHash(inputs: unknown[]): string {
  return crypto.createHash('md5').update(JSON.stringify(inputs)).digest('hex');
}

/** Cap the number of conventions per domain. @param conventions The conventions to cap. @param max The per-domain maximum. @returns The capped conventions. */
export function capPerDomain(conventions: Convention[], max: number): Convention[] {
  const byDomain = new Map<string, Convention[]>();
  for (const c of conventions) {
    const list = byDomain.get(c.domain) ?? [];
    list.push(c);
    byDomain.set(c.domain, list);
  }
  const result: Convention[] = [];
  for (const [, list] of byDomain) {
    result.push(...list.slice(0, max));
  }
  return result;
}

// ─── Domain Miners ───────────────────────────────────────────────────────────

/**
 * Mine `usage-pair` conventions.
 *
 * For each function F with call-set {A, B, C}, each call A is a potential
 * antecedent. For each antecedent A, find all functions that call A. Among
 * those, compute which other calls X co-occur with confidence ≥ pairConfidence
 * and support ≥ minCorpus.
 */
function mineUsagePairs(db: SqliteDatabase, config: ConventionMiningConfig): Convention[] {
  const funcs = db
    .prepare(`SELECT id, name, file_path, line_number FROM functions`)
    .all() as UsagePairFuncRow[];
  const calls = db
    .prepare(`SELECT caller_id, callee_name FROM function_calls`)
    .all() as MineCallRow[];
  // The index's `function_calls` rows say who calls whom, not which call acts
  // on which value, so they evidence no obligation: this path mines no call
  // pairs. The audit mines them from the function-index fact's discharges.
  return mineUsagePairsFromFacts(funcs, calls, new Map(), config);
}

/** The import form a parsed import statement was classified as (regex, not AST). */
type ImportFormShape = 'default' | 'named' | 'namespace' | 'side-effect' | 'require';

/**
 * The pure import-form miner — byte-identical logic to the legacy `mineImportForm`
 * DB miner, over a per-file import projection.
 *
 * The legacy miner read `SELECT DISTINCT file_path FROM functions` (files that
 * *have indexed functions*), parsed each file's source with `parseFileImports`,
 * and reduced the `(source, directory)` histogram to a dominant-form convention.
 * This pure miner drives off the same distinct file set (the caller derives it
 * from the `function-index` fact, preserving first-appearance order) and reads
 * each file's imports from the projection — so a file with imports but no
 * indexed functions contributes nothing on either path.
 * @param files The distinct file paths to mine.
 * @param getImports Callback returning a file's parsed imports.
 * @param config The convention mining config.
 * @returns The mined import-form conventions.
 */
export function mineImportFormFromFacts(
  files: readonly string[],
  getImports: (filePath: string) => ReadonlyArray<{ source: string; form: ImportFormShape; line: number }> | undefined,
  config: ConventionMiningConfig,
): Convention[] {
  const conventions: Convention[] = [];

  // (source, directory) -> Map<form, count>
  const formCounts = new Map<string, Map<string, number>>();
  // (source, directory) -> exemplar
  const exemplars = new Map<string, { file: string; line: number; form: string }>();

  for (const file of files) {
    const imports = getImports(file);
    if (!imports) continue;

    const directory = path.dirname(file) || '.';
    for (const imp of imports) {
      const source = imp.source;
      const form = imp.form;

      const key = `${source}::${directory}`;
      if (!formCounts.has(key)) formCounts.set(key, new Map());
      const fc = formCounts.get(key)!;
      fc.set(form, (fc.get(form) ?? 0) + 1);

      // Track exemplar (first one wins; line 0 mirrors the legacy miner)
      if (!exemplars.has(key)) {
        exemplars.set(key, { file, line: 0, form });
      }
    }
  }

  // For each (source, directory) pair, find dominant form
  for (const [key, fc] of formCounts) {
    const [source, directory] = key.split('::');
    const mode = summarizeModes(fc, config);
    if (!mode) continue;
    pushModeConvention(conventions, mode, {
      domain: 'import-form',
      antecedent: source,
      consequent: mode.dominant,
      pattern: minorityLabel(fc, mode.dominant) || null,
      directory,
      exemplar: exemplars.get(key),
      hash: computeHash([source, directory, mode.dominant, mode.maxCount, mode.total]),
    });
  }

  return conventions;
}

/**
 * Mine `import-form` conventions.
 *
 * Per (source, directory) pair, compute the dominant import form. Reads source
 * files from disk to parse import statements, since import form data is not
 * persisted in the functions table. Thin wrapper over
 * {@link mineImportFormFromFacts} — it reads the same distinct-file set the pure
 * miner drives off, parses each source with `parseFileImports`, and projects to
 * the `{source, form, line}` shape the pure miner consumes.
 */
function mineImportForm(
  db: SqliteDatabase,
  config: ConventionMiningConfig,
  projectRoot?: string,
  getSource?: (filePath: string) => string | undefined,
): Convention[] {
  // Get unique file paths (the directory is derived from the path, not queried —
  // `path.dirname(file) || '.'` is equivalent to the old `dir_part` discriminator).
  const rows = db
    .prepare(`SELECT DISTINCT file_path FROM functions WHERE file_path IS NOT NULL`)
    .all() as Array<{ file_path: string }>;

  const files: string[] = [];
  const importsByFile = new Map<string, Array<{ source: string; form: ImportFormShape; line: number }>>();
  const seen = new Set<string>();

  for (const row of rows) {
    if (seen.has(row.file_path)) continue;
    seen.add(row.file_path);
    files.push(row.file_path);

    const fullPath =
      projectRoot && !path.isAbsolute(row.file_path)
        ? path.join(projectRoot, row.file_path)
        : row.file_path;
    let content: string;
    const provided = getSource?.(row.file_path) ?? getSource?.(fullPath);
    if (provided !== undefined) {
      content = provided;
    } else {
      try {
        content = fs.readFileSync(fullPath, 'utf-8');
      } catch {
        continue;
      }
    }

    importsByFile.set(
      row.file_path,
      parseFileImports(content).map((imp) => ({ source: imp.source, form: imp.form, line: imp.line })),
    );
  }

  return mineImportFormFromFacts(files, (fp) => importsByFile.get(fp), config);
}

/**
 * Mine `error-handling` conventions.
 *
 * Per directory, compute the dominant error-handling shape among functions
 * that *have* error handling. Functions without any error handling are
 * excluded from the corpus and never flagged as deviants.
 */
function mineErrorHandling(
  db: SqliteDatabase,
  config: ConventionMiningConfig,
): Convention[] {
  const funcs = db
    .prepare(
      `SELECT id, name, file_path, line_number, body
       FROM functions
       WHERE body IS NOT NULL`,
    )
    .all() as ErrorHandlingFuncRow[];
  return mineErrorHandlingFromFacts(funcs, config);
}

/**
 * One exported-function row for `mineExportShapeFromFacts` — the same
 * projection the DB miner reads (`SELECT id, name, file_path, line_number FROM
 * functions WHERE is_exported = 1`). The `id` is a key only (the exemplar
 * anchor is `(file, line)`), so the phase fact's array index is equivalent.
 */
export interface ExportShapeFuncRow {
  id: number;
  name: string;
  file_path: string;
  line_number: number;
}

/**
 * Join a group's non-dominant forms into a `form:count,form:count` label. The
 * import-form, export-shape, and error-handling miners all reduce a
 * `Map<form, count>` to its dominant form plus a minority reference label; this
 * is the shared label computation.
 */
function minorityLabel(counts: Map<string, number>, dominant: string): string {
  return [...counts.entries()]
    .filter(([f]) => f !== dominant)
    .map(([f, c]) => `${f}:${c}`)
    .join(',');
}

/**
 * Reduce a group's `Map<form, count>` to its dominant form, or null when the
 * group is below the corpus minimum or the dominant form does not clear the
 * mode-share gate. Shared by the import-form, export-shape, and error-handling
 * miners so the total/dominant/mode-share math lives once.
 */
function summarizeModes(
  counts: Map<string, number>,
  config: ConventionMiningConfig,
): { dominant: string; maxCount: number; total: number } | null {
  const total = [...counts.values()].reduce((s, c) => s + c, 0);
  if (total < config.minCorpus) return null;
  let maxCount = 0;
  let dominant = '';
  for (const [form, count] of counts) {
    if (count > maxCount) {
      maxCount = count;
      dominant = form;
    }
  }
  const modeShare = maxCount / total;
  if (modeShare < config.modeShare || maxCount < config.minCorpus) return null;
  return { dominant, maxCount, total };
}

/**
 * Push one dominant-form convention onto `conventions`. The import-form,
 * export-shape, and error-handling miners each reduce a group's histogram to a
 * dominant form and emit a single `Convention` whose `file_path`/`line` are
 * always null, `confidence` is the mode share rounded to 4 decimals, and the
 * exemplar anchors are null-coalesced — so that tail lives here once and the
 * three miners pass only their domain-specific fields.
 */
function pushModeConvention(
  conventions: Convention[],
  mode: { dominant: string; maxCount: number; total: number },
  fields: {
    domain: Convention['domain'];
    antecedent: string | null;
    consequent: string | null;
    pattern: string | null;
    directory: string | null;
    exemplar: { file: string; line: number } | undefined;
    hash: string;
  },
): void {
  conventions.push({
    domain: fields.domain,
    rule_id: `conventions/${fields.domain}`,
    antecedent: fields.antecedent,
    consequent: fields.consequent,
    pattern: fields.pattern,
    directory: fields.directory,
    file_path: null,
    line: null,
    support: mode.maxCount,
    total_cases: mode.total,
    confidence: Math.round((mode.maxCount / mode.total) * 10000) / 10000,
    exemplar_file: fields.exemplar?.file ?? null,
    exemplar_line: fields.exemplar?.line ?? null,
    hash: fields.hash,
  });
}

/**
 * Shared histogram → conventions tail for export-shape mining. `dirForms` is
 * directory → Map<form, count> and `dirExemplars` directory → first-seen anchor;
 * both the pure (`mineExportShapeFromFacts`) and DB (`mineExportShape`) miners
 * build these maps and reduce them through this one function, so the dominant-
 * form selection and confidence math can never drift between the two paths.
 */
function buildExportShapeConventions(
  dirForms: Map<string, Map<string, number>>,
  dirExemplars: Map<string, { file: string; line: number; form: string }>,
  config: ConventionMiningConfig,
): Convention[] {
  const conventions: Convention[] = [];

  for (const [directory, forms] of dirForms) {
    const mode = summarizeModes(forms, config);
    if (!mode) continue;
    pushModeConvention(conventions, mode, {
      domain: 'export-shape',
      antecedent: null,
      consequent: null,
      pattern: mode.dominant,
      directory,
      exemplar: dirExemplars.get(directory),
      hash: computeHash([directory, mode.dominant, mode.maxCount, mode.total]),
    });
  }

  return conventions;
}

/**
 * Mine `export-shape` conventions from facts — the pure, AST-served path the
 * phase model runs (`function-index` + `export-form` facts). `getExportForm`
 * resolves a file's exported `(name, isDefault)` pairs from the `export-form`
 * fact, which is the AST-extracted exports set (`extractExports`) the legacy
 * reducer read as `exportsMap`. No source fallback: the phase model always has
 * the export-form fact, so an absent file simply contributes no row.
 * @param funcs The function-index rows to mine.
 * @param config The convention mining config.
 * @param getExportForm Callback resolving a file's exported (name, isDefault) pairs.
 * @returns The mined export-shape conventions.
 */
export function mineExportShapeFromFacts(
  funcs: ExportShapeFuncRow[],
  config: ConventionMiningConfig,
  getExportForm?: (filePath: string) => Array<{ name: string; isDefault: boolean }> | undefined,
): Convention[] {
  const dirForms = new Map<string, Map<string, number>>();
  const dirExemplars = new Map<string, { file: string; line: number; form: string }>();

  for (const row of funcs) {
    const fileExports = getExportForm?.(row.file_path);
    if (!fileExports) continue;
    const match = fileExports.find((e) => e.name === row.name);
    if (!match) continue;
    const form: 'default' | 'named' = match.isDefault ? 'default' : 'named';

    const directory = path.dirname(row.file_path) || '.';
    if (!dirForms.has(directory)) dirForms.set(directory, new Map());
    const forms = dirForms.get(directory)!;
    forms.set(form, (forms.get(form) ?? 0) + 1);

    if (!dirExemplars.has(directory)) {
      dirExemplars.set(directory, { file: row.file_path, line: row.line_number, form });
    }
  }

  return buildExportShapeConventions(dirForms, dirExemplars, config);
}

/**
 * Mine `export-shape` conventions.
 *
 * Per directory, compute the dominant export style (default vs named) among
 * exported functions. Reads source files from disk to determine the export
 * form, since it is not stored in the functions table metadata.
 */
function mineExportShape(
  db: SqliteDatabase,
  config: ConventionMiningConfig,
  projectRoot?: string,
  getSource?: (filePath: string) => string | undefined,
  getExports?: (filePath: string) => ExportInfo[] | undefined,
): Convention[] {
  const rows = db
    .prepare(
      `SELECT id, name, file_path, line_number
       FROM functions
       WHERE is_exported = 1`,
    )
    .all() as ExportShapeFuncRow[];

  // directory -> Map<form, count>
  const dirForms = new Map<string, Map<string, number>>();
  const dirExemplars = new Map<string, { file: string; line: number; form: string }>();

  for (const row of rows) {
    // B2: Use AST-extracted exports when available (pipeline audit path),
    // fall back to source-code regex parsing for mining runs that lack AST data.
    const fileExports = getExports?.(row.file_path);
    let form: 'default' | 'named' | null;
    if (fileExports) {
      form = detectExportForm(row.name, fileExports);
    } else {
      const fullPath =
        projectRoot && !path.isAbsolute(row.file_path)
          ? path.join(projectRoot, row.file_path)
          : row.file_path;
      let content: string;
      const provided = getSource?.(row.file_path) ?? getSource?.(fullPath);
      if (provided !== undefined) {
        content = provided;
      } else {
        try {
          content = fs.readFileSync(fullPath, 'utf-8');
        } catch {
          continue;
        }
      }
      form = _detectExportFormFromSource(fullPath, row.name, content);
    }
    if (!form) continue;

    const directory = path.dirname(row.file_path) || '.';
    if (!dirForms.has(directory)) dirForms.set(directory, new Map());
    const forms = dirForms.get(directory)!;
    forms.set(form, (forms.get(form) ?? 0) + 1);

    if (!dirExemplars.has(directory)) {
      dirExemplars.set(directory, {
        file: row.file_path,
        line: row.line_number,
        form,
      });
    }
  }

  return buildExportShapeConventions(dirForms, dirExemplars, config);
}

/**
 * Classify a function into its export kind for naming-convention partitioning.
 *
 *   - react-component: entity_type = 'component' (JSX-returning / PascalCase React entities)
 *   - hook:            name starts with "use" followed by uppercase (e.g. useState, useAuth)
 *   - function:        everything else
 *
 * Constants (top-level literal-initialized) are not stored in the functions table
 * and therefore produce no population — permitted per Spec 22 R5.1.
 *
 * Also labels each export the rule engine sees, so a naming rule scoped to a
 * kind judges exactly the population the miner counted.
 * @param row - The function's name, entity type and component type.
 * @returns The export kind it is counted under.
 */
export function classifyExportKind(row: {
  name: string;
  entity_type: string;
  component_type: string | null;
}): ExportKind {
  if (row.entity_type === 'component' || row.component_type !== null) {
    return 'react-component';
  }
  // Hook: starts with "use" followed by uppercase letter
  if (/^use[A-Z]/.test(row.name)) {
    return 'hook';
  }
  return 'function';
}

/**
 * Mine `naming` conventions.
 *
 * Per (directory, export_kind), compute the dominant casing convention for
 * exported symbols. Non-Latin identifiers are excluded (Spec 21 R5.4).
 *
 * Spec 22 R5.1: populations are partitioned by export kind before computing
 * a mode. A directory's convention is computed per kind; kinds with sub-
 * minCorpus populations produce nothing.
 */
function mineNaming(db: SqliteDatabase, config: ConventionMiningConfig): Convention[] {
  const funcs = db
    .prepare(
      `SELECT id, name, file_path, line_number, entity_type, component_type
       FROM functions
       WHERE is_exported = 1`,
    )
    .all() as NamingFuncRow[];
  return mineNamingFromFacts(funcs, config);
}

// ─── Pure miners (Spec 68 §3.2) ──────────────────────────────────────────────
// The three DB-tight miners below (usage-pair / error-handling / naming) are
// thin wrappers over these pure functions: the same algorithm that runs over
// SQLite `functions` + `function_calls` rows also runs over the phase model's
// `function-index` fact (via `mineConventionsFromFunctionIndex` in
// `src/phase/conventionMining.ts`). Import-form and export-shape stay on the
// DB path — they read source/export data the `function-index` fact does not
// carry (the `imports` / `export-form` facts are §9's concern).

/** The function-row projection usage-pair mining needs. */
export interface UsagePairFuncRow {
  id: number;
  name: string;
  file_path: string;
  line_number: number;
}

/** The function-row projection error-handling mining needs. */
export interface ErrorHandlingFuncRow {
  id: number;
  name: string;
  file_path: string;
  line_number: number;
  body: string | null;
}

/** The function-row projection naming mining needs. */
export interface NamingFuncRow {
  id: number;
  name: string;
  file_path: string;
  line_number: number;
  entity_type: string;
  component_type: string | null;
}

/** A function-call row (caller → callee), shared by both callers of the miner. */
export interface MineCallRow {
  caller_id: number;
  callee_name: string;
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
  const keyOf = (file: string, name: string): string => `${path.dirname(file)}\0${last(name)}`;
  for (const f of funcs) {
    fileOf.set(f.id, f.file_path);
    const key = keyOf(f.file_path, f.name);
    const ids = byDirName.get(key);
    if (ids) ids.push(f.id);
    else byDirName.set(key, [f.id]);
  }
  // Each helper's own reach, COMPANION_DEPTH - 1 levels below a caller.
  let reach = new Map<number, Set<string>>();
  for (const [id, calls] of direct) reach.set(id, new Set(calls));
  for (let depth = 1; depth < COMPANION_DEPTH; depth++) {
    const next = new Map<number, Set<string>>();
    for (const [id, calls] of direct) {
      const out = new Set(calls);
      const file = fileOf.get(id);
      if (file !== undefined) {
        for (const callee of calls) {
          for (const h of byDirName.get(keyOf(file, callee)) ?? []) {
            if (h !== id) for (const c of reach.get(h) ?? []) out.add(c);
          }
        }
      }
      next.set(id, out);
    }
    reach = next;
  }
  const memo = new Map<string, ReadonlySet<string>>();
  return (id, antecedent) => {
    const key = `${id}\0${antecedent}`;
    const known = memo.get(key);
    if (known) return known;
    const calls = direct.get(id) ?? new Set<string>();
    const out = new Set(calls);
    const file = fileOf.get(id);
    if (file !== undefined) {
      for (const callee of calls) {
        if (last(callee) === last(antecedent)) continue;
        for (const h of byDirName.get(keyOf(file, callee)) ?? []) {
          if (h !== id) for (const c of reach.get(h) ?? []) out.add(c);
        }
      }
    }
    memo.set(key, out);
    return out;
  };
}

/**
 * The pure usage-pair miner over rows: a pair is mined when enough of an
 * antecedent's direct callers also call the consequent directly, on the value
 * the antecedent's call returned.
 *
 * @param funcs - The function rows.
 * @param calls - The caller→callee call rows.
 * @param discharges - Per caller id, its `dischargeKey`s: the (antecedent, consequent)
 *   pairs where the consequent is called on the antecedent's result. A pair
 *   co-occurring without one is not counted.
 * @param config - The convention mining config.
 * @returns The mined usage-pair conventions.
 */
export function mineUsagePairsFromFacts(
  funcs: UsagePairFuncRow[],
  calls: MineCallRow[],
  discharges: ReadonlyMap<number, ReadonlySet<string>>,
  config: ConventionMiningConfig,
): Convention[] {
  const conventions: Convention[] = [];

  const directSets = new Map<number, Set<string>>();
  for (const cr of calls) {
    if (!directSets.has(cr.caller_id)) directSets.set(cr.caller_id, new Set());
    directSets.get(cr.caller_id)!.add(cr.callee_name);
  }
  // Mining reads direct calls only: folding helpers' bodies in mines their
  // internals as conventions (every `writeDetailJSON` caller "calls"
  // `w.WriteHeader` through a sibling `writeJSON`). A helper may still
  // *satisfy* a mined pair — that is the rule's (companionCalls).
  const callSets = directSets;

  const projectSymbols = new Set<string>();
  for (const r of funcs) {
    projectSymbols.add(r.name);
  }

  const antecedentCallers = new Map<string, Set<number>>();
  for (const cr of calls) {
    if (!antecedentCallers.has(cr.callee_name)) antecedentCallers.set(cr.callee_name, new Set());
    antecedentCallers.get(cr.callee_name)!.add(cr.caller_id);
  }

  for (const [antecedent, callerIds] of antecedentCallers) {
    if (BUILT_IN_CALLEES.has(antecedent) || !projectSymbols.has(antecedent)) continue;

    const total = callerIds.size;
    if (total < config.minCorpus) continue;

    const coOccurCounts = new Map<string, number>();
    for (const cid of callerIds) {
      const callSet = callSets.get(cid);
      if (!callSet) continue;
      for (const callee of callSet) {
        if (callee === antecedent) continue;
        if (BUILT_IN_CALLEES.has(callee)) continue;
        // `db.select().from(t)`: a method of an unnamed value is no obligation.
        if (isMethodOfCallResult(callee)) continue;
        // Co-occurring is not owing: the consequent must be called on the value
        // the antecedent produced (`tx.Commit` on Begin's `tx`), not merely read
        // it (`errors.Is(err, …)`) or sit beside it (a lock near a pure helper).
        if (!discharges.get(cid)?.has(dischargeKey([antecedent, callee]))) continue;
        coOccurCounts.set(callee, (coOccurCounts.get(callee) ?? 0) + 1);
      }
    }

    for (const [consequent, support] of coOccurCounts) {
      const confidence = support / total;
      if (confidence >= config.pairConfidence && support >= config.minCorpus) {
        let exemplarFile: string | null = null;
        let exemplarLine: number | null = null;
        for (const cid of callerIds) {
          if (callSets.get(cid)?.has(consequent)) {
            const funcRow = funcs.find((r) => r.id === cid);
            if (funcRow) {
              exemplarFile = funcRow.file_path;
              exemplarLine = funcRow.line_number;
              break;
            }
          }
        }

        conventions.push({
          domain: 'usage-pair',
          rule_id: 'conventions/usage-pair',
          antecedent,
          consequent,
          pattern: null,
          directory: null,
          file_path: null,
          line: null,
          support,
          total_cases: total,
          confidence: Math.round(confidence * 10000) / 10000,
          exemplar_file: exemplarFile,
          exemplar_line: exemplarLine,
          hash: computeHash([antecedent, consequent, support, total]),
        });
      }
    }
  }

  return conventions;
}

/** One function as receiver-bound pair mining reads it: its calls, the local
 *  names it imports (a call rooted at an import is not on a value), and its
 *  deferred releases. */
export interface ReceiverPairFuncRow {
  id: number;
  file_path: string;
  line_number: number;
  calls: readonly string[];
  imported: readonly string[];
  deferredReleases: readonly DeferredRelease[];
}

/**
 * Mine receiver-bound `usage-pair` conventions (`.Lock` → `.Unlock`). A pair is
 * evidenced only by a release: a function that calls `R.A()` and then
 * `defer R.B()`. Among the functions that call A on some value, the share that
 * release it that way is the confidence; same thresholds as project pairs. A
 * method used after the release (`rows.Next` after `defer rows.Close()`) or
 * one that is never deferred (`.Lock` as a consequent) mines nothing.
 *
 * @param funcs The functions with their calls, imports and deferred releases.
 * @param config The convention mining config.
 * @returns The mined receiver-bound pairs (antecedent/consequent keyed `.Method`).
 */
export function mineReceiverPairsFromFacts(
  funcs: readonly ReceiverPairFuncRow[],
  config: ConventionMiningConfig,
): Convention[] {
  const totals = new Map<string, number>();
  const together = new Map<string, Map<string, number>>();
  const exemplar = new Map<string, ReceiverPairFuncRow>();
  for (const fn of funcs) {
    const called = new Set<string>();
    for (const methods of methodsByReceiver(fn.calls, new Set(fn.imported)).values()) {
      for (const m of methods) called.add(m);
    }
    for (const a of called) totals.set(a, (totals.get(a) ?? 0) + 1);
    const released = new Set<string>();
    for (const r of fn.deferredReleases) {
      for (const a of r.after) {
        const key = `${a}\u0000${r.method}`;
        if (a === r.method || released.has(key)) continue;
        released.add(key);
        let row = together.get(a);
        if (!row) together.set(a, (row = new Map()));
        row.set(r.method, (row.get(r.method) ?? 0) + 1);
        if (!exemplar.has(key)) exemplar.set(key, fn);
      }
    }
  }
  const conventions: Convention[] = [];
  for (const [a, row] of together) {
    const total = totals.get(a) ?? 0;
    if (total < config.minCorpus) continue;
    for (const [b, support] of row) {
      const confidence = support / total;
      if (confidence < config.pairConfidence || support < config.minCorpus) continue;
      const antecedent = receiverPairKey(a);
      const consequent = receiverPairKey(b);
      const ex = exemplar.get(`${a}\u0000${b}`) ?? null;
      conventions.push({
        domain: 'usage-pair',
        rule_id: 'conventions/usage-pair',
        antecedent,
        consequent,
        pattern: null,
        directory: null,
        file_path: null,
        line: null,
        support,
        total_cases: total,
        confidence: Math.round(confidence * 10000) / 10000,
        exemplar_file: ex?.file_path ?? null,
        exemplar_line: ex?.line_number ?? null,
        hash: computeHash([antecedent, consequent, support, total]),
      });
    }
  }
  return conventions;
}

/** The pure error-handling miner — byte-identical logic to `mineErrorHandling`. @param funcs The function rows carrying bodies. @param config The convention mining config. @returns The mined error-handling conventions. */
export function mineErrorHandlingFromFacts(
  funcs: ErrorHandlingFuncRow[],
  config: ConventionMiningConfig,
): Convention[] {
  const conventions: Convention[] = [];

  const dirShapes = new Map<string, Map<string, number>>();
  const dirExemplars = new Map<string, { file: string; line: number; shape: string }>();

  for (const row of funcs) {
    const body: string | undefined = row.body ?? undefined;
    const shape = detectErrorHandlingShape(body, errorHandlingLanguageOf(row.file_path));
    if (!shape) continue; // no error handling → skip

    const directory = path.dirname(row.file_path) || '.';
    if (!dirShapes.has(directory)) dirShapes.set(directory, new Map());
    const shapes = dirShapes.get(directory)!;
    shapes.set(shape, (shapes.get(shape) ?? 0) + 1);

    if (!dirExemplars.has(directory)) {
      dirExemplars.set(directory, {
        file: row.file_path,
        line: row.line_number,
        shape,
      });
    }
  }

  for (const [directory, shapes] of dirShapes) {
    const mode = summarizeModes(shapes, config);
    if (!mode) continue;
    pushModeConvention(conventions, mode, {
      domain: 'error-handling',
      antecedent: null,
      consequent: null,
      pattern: mode.dominant,
      directory,
      exemplar: dirExemplars.get(directory),
      hash: computeHash([directory, mode.dominant, mode.maxCount, mode.total]),
    });
  }

  return conventions;
}

/** The pure naming miner — byte-identical logic to `mineNaming`. @param funcs The function rows to classify. @param config The convention mining config. @returns The mined naming conventions. */
export function mineNamingFromFacts(
  funcs: NamingFuncRow[],
  config: ConventionMiningConfig,
): Convention[] {
  const conventions: Convention[] = [];

  type KindCasingMap = Map<string, Map<string, number>>;
  const dirKindCases = new Map<string, KindCasingMap>();
  type KindExemplarMap = Map<string, { file: string; line: number; casing: string }>;
  const dirKindExemplars = new Map<string, KindExemplarMap>();

  for (const row of funcs) {
    const casing = detectCase(row.name);
    if (!casing) continue; // non-Latin or unclassifiable → skip

    const kind = classifyExportKind(row);
    const directory = path.dirname(row.file_path) || '.';

    if (!dirKindCases.has(directory)) dirKindCases.set(directory, new Map());
    const kindCases = dirKindCases.get(directory)!;
    if (!kindCases.has(kind)) kindCases.set(kind, new Map());
    const cases = kindCases.get(kind)!;
    cases.set(casing, (cases.get(casing) ?? 0) + 1);

    if (!dirKindExemplars.has(directory)) dirKindExemplars.set(directory, new Map());
    const kindExemplars = dirKindExemplars.get(directory)!;
    if (!kindExemplars.has(kind)) {
      kindExemplars.set(kind, {
        file: row.file_path,
        line: row.line_number,
        casing,
      });
    }
  }

  for (const [directory, kindCases] of dirKindCases) {
    const kindExemplars = dirKindExemplars.get(directory)!;

    for (const [kind, cases] of kindCases) {
      const total = [...cases.values()].reduce((s, c) => s + c, 0);
      if (total < config.minCorpus) continue;

      let maxCount = 0;
      let dominantCase = '';
      for (const [casing, count] of cases) {
        if (count > maxCount) {
          maxCount = count;
          dominantCase = casing;
        }
      }

      const modeShare = maxCount / total;
      if (modeShare >= config.modeShare && maxCount >= config.minCorpus) {
        const exemplar = kindExemplars.get(kind);

        conventions.push({
          domain: 'naming',
          rule_id: 'conventions/naming',
          antecedent: null,
          consequent: null,
          pattern: dominantCase,
          directory,
          file_path: null,
          line: null,
          support: maxCount,
          total_cases: total,
          confidence: Math.round(modeShare * 10000) / 10000,
          exemplar_file: exemplar?.file ?? null,
          exemplar_line: exemplar?.line ?? null,
          export_kind: kind,
          hash: computeHash([directory, kind, dominantCase, maxCount, total]),
        });
      }
    }
  }

  return conventions;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Compute a content hash of the miner inputs for change detection.
 * Callers can store this in the meta table to skip re-mining when unchanged.
 */
/**
 * Increment this when the miner algorithm changes (new domains, new logic,
 * threshold changes not captured by ConventionMiningConfig). The version is
 * folded into the skip-hash so that miner upgrades force re-mining rather
 * than silently reusing stale results from the old algorithm.
 */
export const MINER_VERSION = 2;

/**
 * Compute a content hash of the miner inputs for change detection.
 * Callers can store this in the meta table to skip re-mining when unchanged.
 * Includes MINER_VERSION so that algorithm changes force a re-mine.
 * @param db The SQLite database to hash inputs from.
 * @param config The convention mining config.
 * @returns The computed input hash string.
 */
export function computeMinerInputHash(
  db: SqliteDatabase,
  config: ConventionMiningConfig,
): string {
  // Hash actual content — not just counts — so two corpora with identical
  // counts but different functions produce different hashes and are mined.
  // Read the body LENGTH via SQL, not the full body text: the hash only needs
  // the length (content identity is already carried by `content_hash`), and
  // loading the whole `body` column here would be an O(total-source) read on
  // the single-file `changed` hook path — the same cost scoped-DRY introduced
  // and the whole-table-read guard forbids.
  const rows = db.prepare(
    'SELECT name, content_hash, LENGTH(COALESCE(body, \'\')) as body_len FROM functions ORDER BY name, content_hash'
  ).all() as Array<{ name: string; content_hash: string; body_len: number }>;
  const callRows = db.prepare(
    'SELECT fc.callee_name FROM function_calls fc ORDER BY fc.callee_name'
  ).all() as Array<{ callee_name: string }>;
  // Module boundaries are mined from resolved imports: an edit that changes
  // only imports must re-mine them.
  const importRows = db.prepare(
    "SELECT file_path, resolved_path FROM import_specifiers WHERE classification = 'internal-resolved' ORDER BY file_path, resolved_path"
  ).all() as Array<{ file_path: string; resolved_path: string | null }>;

  return computeHash([
    MINER_VERSION,
    rows.map(r => [r.name, r.content_hash, r.body_len]),
    callRows.map(r => r.callee_name),
    importRows.map(r => [r.file_path, r.resolved_path]),
    config,
  ]);
}

/**
 * Mine all five convention domains from the SQLite index.
 *
 * @param db           The better-sqlite3 database instance.
 * @param config       Threshold configuration for the miner.
 * @param projectRoot  Optional project root — required for import-form and
 *                     export-shape mining to resolve file paths.
 * @param getSource    Optional callback to read a file's source (avoids disk reads).
 * @param getExports   Optional callback for AST-based export-form detection.
 * @returns Array of mined conventions (uncapped — caller should upsert).
 */
export function mineConventions(
  db: SqliteDatabase,
  config: ConventionMiningConfig,
  projectRoot?: string,
  getSource?: (filePath: string) => string | undefined,
  getExports?: (filePath: string) => ExportInfo[] | undefined,
): Convention[] {
  const conventions: Convention[] = [];

  // 1. Usage Pairs
  conventions.push(...mineUsagePairs(db, config));

  // 2. Import Form (reads files from disk unless getSource provided)
  conventions.push(...mineImportForm(db, config, projectRoot, getSource));

  // 3. Error Handling
  conventions.push(...mineErrorHandling(db, config));

  // 4. Export Shape (reads files from disk unless getSource provided;
  //    B2: getExports enables AST-based export-form detection via function-index facts)
  conventions.push(...mineExportShape(db, config, projectRoot, getSource, getExports));

  // 5. Naming
  conventions.push(...mineNaming(db, config));

  // 6. Module boundaries (directory A never imports B; B imports A)
  conventions.push(...mineModuleBoundariesFromDb(db, config, projectRoot));

  // Cap per domain
  return capPerDomain(conventions, config.maxConventionsPerDomain);
}
