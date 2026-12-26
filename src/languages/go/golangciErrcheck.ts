/**
 * The errcheck policy a Go project's golangci-lint config sets: which dropped
 * errors its own linter leaves unreported. The config is the authority. A drop
 * it accepts is the team's decision, not a finding.
 *
 * Read from the nearest `.golangci.yml` / `.yaml` above the file (golangci-lint
 * looks there too):
 * - v2 `linters.exclusions.presets` listing `std-error-handling`, or v1
 *   `issues.exclude-use-default` left on (its default) without `EXC0001` in
 *   `issues.include`: errcheck stays quiet on printing, closing, flushing,
 *   `os.Remove(All)`, `os.(Un)Setenv` and std stream writes;
 * - `linters(-)settings.errcheck.exclude-functions`: the functions and methods
 *   it names (`os.Remove`, `path/filepath.Walk`, `(*bytes.Buffer).Write`).
 * With no such file, golangci-lint is not in use and errcheck's own defaults
 * are the authority: the caller applies those.
 *
 * The keys sit at fixed places, so the file is read by its lines and
 * indentation, not parsed as YAML: a flow sequence (`presets: [a, b]`) is read
 * too; anchors and the TOML and JSON forms are not, and leave the defaults.
 */
import * as path from 'path';
import { readText } from '../readText.js';

/** What a project's golangci config says about dropped errors. */
export interface ErrcheckPolicy {
  /** The `std-error-handling` exclusion applies. */
  readonly stdErrorHandling: boolean;
  /** Functions and methods errcheck is told to ignore: `pkg/path.Func` or `(*pkg/path.Type).Method`. */
  readonly excludedFunctions: ReadonlySet<string>;
}

/** golangci-lint's `std-error-handling` preset (v1 EXC0001), case-insensitive as golangci compiles it, matched against the callee as errcheck names it. */
const STD_ERROR_HANDLING = /^(?:(?:os\.)?std(?:out|err)\..*|.*Close|.*Flush|os\.Remove(?:All)?|.*print(?:f|ln)?|os\.(?:Un)?Setenv)$/i;

const CONFIG_NAMES = ['.golangci.yml', '.golangci.yaml'];

const byDir = new Map<string, ErrcheckPolicy | null>();

/**
 * The errcheck policy governing a Go file.
 *
 * @param file The file's path.
 * @returns The policy of the nearest golangci config above it, or null when
 *   there is none (errcheck's own defaults apply).
 */
export function errcheckPolicyFor(file: string): ErrcheckPolicy | null {
  return policyIn(path.dirname(path.resolve(file)));
}

function policyIn(dir: string): ErrcheckPolicy | null {
  if (byDir.has(dir)) return byDir.get(dir) ?? null;
  let policy: ErrcheckPolicy | null = null;
  const text = CONFIG_NAMES.map((name) => readText(path.join(dir, name))).find((t) => t !== null);
  if (text !== undefined && text !== null) policy = readPolicy(text);
  else {
    const parent = path.dirname(dir);
    policy = parent === dir ? null : policyIn(parent);
  }
  byDir.set(dir, policy);
  return policy;
}

/**
 * Does the policy leave a dropped error from this callee unreported?
 *
 * @param policy The project's policy.
 * @param callee The callee as `pkg/path.Func` (`os.Remove`, `fmt.Fprintln`)
 *   or errcheck's method symbol (`(*bufio.Writer).Flush`).
 * @returns True when the policy accepts dropping this callee's error (it is
 *   named in exclude-functions, or the std-error-handling preset covers it);
 *   false when the drop is reported.
 */
export function errcheckExcludes(policy: ErrcheckPolicy, callee: string): boolean {
  const plain = callee.replace(/^\(\*?([^)]*)\)/, '$1');
  const shown = plain.slice(plain.lastIndexOf('/') + 1);
  return policy.excludedFunctions.has(callee) || (policy.stdErrorHandling && STD_ERROR_HANDLING.test(shown));
}

/** One meaningful line: its indentation and text without comment. */
interface Line { indent: number; text: string }

function meaningful(text: string): Line[] {
  return text.split('\n')
    .map((raw) => ({ indent: raw.length - raw.trimStart().length, text: raw.replace(/\s+#.*$/, '').trim() }))
    .filter((l) => l.text !== '' && !l.text.startsWith('#'));
}

/** The value and nested lines of the key at `keys`, each key a direct child
 *  of the one before. A sequence may sit at its key's own indentation. */
function block(lines: readonly Line[], keys: readonly string[]): { value: string; items: Line[] } | null {
  let scope: readonly Line[] = lines;
  let value = '';
  for (const key of keys) {
    if (scope.length === 0) return null;
    const childIndent = Math.min(...scope.map((l) => l.indent));
    const i = scope.findIndex((l) => l.indent === childIndent && l.text.startsWith(`${key}:`));
    if (i < 0) return null;
    const own = scope[i];
    let end = i + 1;
    while (end < scope.length && (scope[end].indent > own.indent || (scope[end].indent === own.indent && scope[end].text.startsWith('- ')))) end++;
    value = own.text.slice(key.length + 1).trim();
    scope = scope.slice(i + 1, end);
  }
  return { value, items: [...scope] };
}

/** The scalars of a sequence: block (`- a`) or flow (`[a, b]`). */
function sequence(found: { value: string; items: Line[] } | null): string[] {
  if (!found) return [];
  const unquote = (s: string): string => s.trim().replace(/^['"]|['"]$/g, '');
  if (found.value.startsWith('[')) return found.value.replace(/^\[|\]$/g, '').split(',').map(unquote).filter(Boolean);
  const indent = Math.min(...found.items.map((l) => l.indent));
  return found.items.filter((l) => l.indent === indent && l.text.startsWith('- ')).map((l) => unquote(l.text.slice(2)));
}

/**
 * The policy one golangci config text sets.
 *
 * @param text The config file's YAML text.
 * @returns The policy: `stdErrorHandling` from the preset (v2) or the v1
 *   default exclusions, `excludedFunctions` from errcheck's settings; a text
 *   naming neither gives the v1 default (preset on) or, for v2, nothing excluded.
 */
export function readPolicy(text: string): ErrcheckPolicy {
  const lines = meaningful(text);
  const version = (block(lines, ['version'])?.value ?? '').replace(/['"]/g, '');
  let stdErrorHandling: boolean;
  if (version === '2') {
    stdErrorHandling = sequence(block(lines, ['linters', 'exclusions', 'presets'])).includes('std-error-handling');
  } else {
    const useDefault = (block(lines, ['issues', 'exclude-use-default'])?.value ?? 'true').replace(/['"]/g, '');
    stdErrorHandling = useDefault !== 'false' && !sequence(block(lines, ['issues', 'include'])).includes('EXC0001');
  }
  const functions = [
    ...sequence(block(lines, ['linters', 'settings', 'errcheck', 'exclude-functions'])),
    ...sequence(block(lines, ['linters-settings', 'errcheck', 'exclude-functions'])),
  ];
  return { stdErrorHandling, excludedFunctions: new Set(functions) };
}
