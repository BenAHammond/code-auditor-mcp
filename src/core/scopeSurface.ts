/**
 * A package's surface, combined across the files of each reader-supplied
 * `scope` (Go: the package directory), and the settling of SQL names a
 * per-file pass found declared in a sibling file. Pure functions over the
 * `go-package-bindings` facts; the SQL rules and the receiver consumers use them.
 */

import type { GoPackageBindingFact } from '../facts/packageBindings.js';

/** What a scope (Go: a package directory) declares that SQL built in it can rely on. */
export interface ScopeSurface {
  /** Its package-level `const` names: a Go constant holds only a compile-time value. */
  readonly constants: ReadonlySet<string>;
  /** Function or method name → per-result verdict (see `goDeclarationResults`),
   *  combined across the package's files. */
  readonly results: ReadonlyMap<string, ReadonlyArray<readonly string[] | null>>;
  /** Package-level constant name → its SQL text (see `goConstantSql`). */
  readonly constantSql: ReadonlyMap<string, string>;
  /** Function name → result count, for each function whose last result is `error`. */
  readonly errorResults: ReadonlyMap<string, number>;
}

/**
 * Each file's package surface, combined across every file of the reader's
 * `scope` (Go: the package directory): the SQL rules use it to settle a name
 * the per-file pass found declared in a sibling file.
 *
 * @param facts - The `go-package-bindings` facts (one per Go file).
 * @returns File → its package's constants and function results.
 */
export function scopeSurfaceByFile(facts: readonly GoPackageBindingFact[]): Map<string, ScopeSurface> {
  const byDir = new Map<string, { constants: Set<string>; results: Map<string, Array<readonly string[] | null>>; constantSql: Map<string, string>; errorResults: Map<string, number> }>();
  for (const fact of facts) {
    let surface = byDir.get(fact.scope);
    if (!surface) byDir.set(fact.scope, (surface = { constants: new Set(), results: new Map(), constantSql: new Map(), errorResults: new Map() }));
    // A test-only file's declarations and writes are compiled only into the
    // tests, so they settle nothing for the production files beside it.
    if (fact.testOnly) continue;
    for (const { name, binding } of fact.bindings) if (binding.kind === 'const') surface.constants.add(name);
    for (const { name, text } of fact.constantSql ?? []) if (!surface.constantSql.has(name)) surface.constantSql.set(name, text);
    for (const { name, count } of fact.errorResults ?? []) surface.errorResults.set(name, count);
    for (const { name, results } of fact.results) {
      const prior = surface.results.get(name);
      surface.results.set(name, prior
        ? results.map((r, i) => (r && prior[i] ? [...new Set([...r, ...prior[i]!])] : null))
        : [...results]);
    }
  }
  const byFile = new Map<string, ScopeSurface>();
  for (const fact of facts) {
    const surface = byDir.get(fact.scope);
    if (surface) byFile.set(fact.file, surface);
  }
  return byFile;
}

/**
 * True when a Go SQL site's only unproven parts are sibling-file names that
 * the package proves value-free: each is a `const`, a function result
 * (`relation()#0`) every declaration of which returns only such values, a
 * field (`Store.stage=`) every write of which is such a value, a check by a
 * validator (`checkNames()?0`) that rejects any argument there that is not
 * identifier text, a parameter of an unexported function or method
 * (`quote(#0)`) that every call in the package passes such a value, or a
 * package-level variable (`tables`) every write of which, in any file, is
 * such a value, a package-level regexp (`re:ident=`) every file compiles from
 * an identifier-only literal, or a nested receiver field (`Repo.opts.Schema=`)
 * every file that writes `Repo.opts` checks at each write, or a choice of
 * such readings (`either:[…]`, see goEitherToken) one of which settles (an
 * empty list never settles anything).
 *
 * @param file - The file of the SQL site.
 * @param names - The sibling-file names the site is safe given.
 * @param surfaceByFile - From {@link scopeSurfaceByFile}.
 * @returns True when every name is proven value-free by the file's package.
 */
export function settledBySiblingConstants(
  file: string,
  names: readonly string[],
  surfaceByFile: ReadonlyMap<string, ScopeSurface>,
): boolean {
  if (names.length === 0) return false;
  const surface = surfaceByFile.get(file);
  if (!surface) return false;
  const settling = new Set<string>();
  const settled = (name: string): boolean => {
    if (surface.constants.has(name)) return true;
    if (settling.has(name)) return true; // a recursive dependency adds no new value
    settling.add(name);
    if (name.startsWith('either:')) {
      // Alternative readings of one value (see goEitherToken): any one settling.
      // A route that fails leaves no name marked as settling for the next.
      const routes = JSON.parse(name.slice('either:'.length)) as string[][];
      return routes.some((route) => {
        const before = new Set(settling);
        if (route.every(settled)) return true;
        for (const n of [...settling]) if (!before.has(n)) settling.delete(n);
        return false;
      });
    }
    const call = /^(.+)\(\)~(\d+)@([\d,]*)$/.exec(name);
    if (call) {
      // A sibling-file function's result at one call: value-free when every
      // parameter it rests on (`#i`) is value-free at that call, and every
      // other name it rests on settles. A function with no such report (not
      // in the package) settles nothing.
      const deps = surface.results.get(`${call[1]}()~`)?.[Number(call[2])];
      if (!deps) return false;
      const free = new Set(call[3] ? call[3].split(',') : []);
      return deps.every((d) => (d.startsWith('#') ? free.has(d.slice(1)) : settled(d)));
    }
    const pattern = /^re:(.+)=$/.exec(name);
    if (pattern) {
      // A package-level regexp a guard reads: every file that writes it
      // compiles one identifier-only literal (see goPatternVerdicts).
      const verdict = surface.results.get(name)?.[0];
      return verdict !== undefined && verdict !== null;
    }
    const nested = /^([^.]+)\.([^.]+)\.([^.]+)=$/.exec(name);
    if (nested) {
      // `Repo.opts.Schema=`: every file that writes Repo.opts checks .Schema
      // at each write (see goNestedFieldVerdicts). A write whose owner type is
      // unknown (`*.opts=`) could be any type's, so it is not settled.
      if (surface.results.has(`*.${nested[2]}=`) || surface.results.has(`${nested[1]}.#=`)) return false;
      const deps = surface.results.get(`${nested[1]}.${nested[2]}.{}=`)?.[0];
      if (!deps) return false;
      const files = deps.filter((d) => /^@[0-9a-f]+$/.test(d));
      const checked = new Set(deps.filter((d) => d.startsWith('@')));
      return files.length > 0 && files.every((f) => checked.has(`${f}.${nested[3]}`))
        && deps.filter((d) => !d.startsWith('@')).every(settled);
    }
    const anyField = /^\?([^.]*)\.([^.]+)=$/.exec(name);
    if (anyField) {
      // Every write of a field of this name, under any owner, in the package
      // (`?.f=`). With the reading value's element type known (`?{}.f=` for an
      // anonymous struct, `?T.f=`), a write owned by another named type cannot
      // reach it, so only that type's writes and those of unknown owner count.
      const [, element, fieldName] = anyField;
      const suffix = `.${fieldName}=`;
      const counts = (key: string): boolean => element === ''
        || key === `*${suffix}` || (element !== '{}' && key === `${element}${suffix}`);
      return [...surface.results].every(([key, verdicts]) =>
        !key.endsWith(suffix) || key === name || !counts(key)
        || (verdicts[0] !== null && (verdicts[0] ?? []).every(settled)));
    }
    const field = /^(.+)\.([^.]+)=$/.exec(name);
    if (field) {
      // A field: its writes in every file of the package, including those
      // whose owner type is unknown (`*.field=`), are value-free.
      // A value of the type written out of sight (`T.#=`) could hold anything.
      if (surface.results.has(`${field[1]}.#=`)) return false;
      const writes = [surface.results.get(name)?.[0], surface.results.get(`*.${field[2]}=`)?.[0]];
      return writes[0] !== undefined && writes.every((w) => w !== null && (w ?? []).every(settled));
    }
    const validator = validatorTokenVerdict(name, surface.results);
    if (validator !== undefined) return validator !== null && validator.every(settled);
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      // A package-level variable declared in a sibling file: every file's
      // writes of it (declaration, assignments, element stores) value-free.
      const writes = surface.results.get(`${name}=`)?.[0];
      return writes !== undefined && writes !== null && writes.every(settled);
    }
    const param = /^(.+)\(#(\d+)\)$/.exec(name);
    if (param) {
      // A caller-chosen parameter of an unexported function: every call of it
      // in the package passes a value-free argument there, and it is never
      // named as a value (called out of sight).
      if (!surface.results.has(param[1]) || surface.results.has(`${param[1]}(#*)`)) return false;
      const passed = surface.results.get(name)?.[0];
      return passed !== undefined && passed !== null && passed.every(settled);
    }
    const token = /^(.+)\(\)#(\d+)$/.exec(name);
    if (!token) return false;
    const deps = surface.results.get(token[1])?.[Number(token[2])];
    return deps !== undefined && deps !== null && deps.every(settled);
  };
  return names.every(settled);
}

/**
 * What the package says of a validator token (see {@link goValidatorVerdicts}).
 *
 * @param token A name a SQL site was found safe given.
 * @param results The package's combined results.
 * @returns `undefined` when the token is not a validator's; null when the
 *   package has no validator of that argument; else the names it relies on.
 */
function validatorTokenVerdict(
  token: string,
  results: ReadonlyMap<string, ReadonlyArray<readonly string[] | null>>,
): readonly string[] | null | undefined {
  const m = /^(.+)\(\)\?(\d+)$/.exec(token);
  if (!m) return undefined;
  const index = Number(m[2]);
  const fixed = results.get(`${m[1]}()?`);
  if (fixed) return fixed[index] ?? null;
  const variadic = results.get(`${m[1]}(...)?`);
  return variadic ? variadic[Math.min(index, variadic.length - 1)] ?? null : null;
}

/** Where a command's value stops being traceable: a parameter some call
 *  passes a value not traced to a literal. */
export interface UntracedParameter {
  /** The function whose parameter it is. */
  readonly fn: string;
  /** The parameter's name, when the package reported it. */
  readonly param?: string;
  /** The first call found passing such a value, when one was seen (a
   *  function used as a value is called out of sight, so none is). */
  readonly call?: { readonly file: string; readonly line: number; readonly arg: string };
}

/**
 * The parameter a Go site's value stops being traceable at: following the
 * site's parameter tokens (`run(#1)`) through what each call passes, the
 * first one that some call fills with a value not proven value-free.
 *
 * @param file - The site's file.
 * @param names - The sibling-file names the site is safe given.
 * @param surfaceByFile - From {@link scopeSurfaceByFile}.
 * @param facts - The `go-package-bindings` facts (for where each call is).
 * @returns The parameter, or null when no parameter token is the cause.
 */
export function untracedParameter(
  file: string,
  names: readonly string[],
  surfaceByFile: ReadonlyMap<string, ScopeSurface>,
  facts: readonly GoPackageBindingFact[],
): UntracedParameter | null {
  const surface = surfaceByFile.get(file);
  if (!surface) return null;
  const scope = facts.find((f) => f.file === file)?.scope;
  const settles = (name: string): boolean => settledBySiblingConstants(file, [name], surfaceByFile);
  const seen = new Set<string>();
  const visit = (name: string): UntracedParameter | null => {
    const param = /^(.+)\(#(\d+)\)$/.exec(name);
    if (!param || seen.has(name)) return null;
    seen.add(name);
    const [, fn, index] = param;
    const passed = surface.results.get(name)?.[0];
    // A deeper parameter it rests on is the more precise answer.
    for (const dep of passed ?? []) {
      const found = visit(dep);
      if (found) return found;
    }
    const outOfSight = surface.results.has(`${fn}(#*)`);
    if (passed !== null && !outOfSight && (passed ?? []).every(settles)) return null;
    const paramName = surface.results.get(`${fn}(#names)`)?.[0]?.[Number(index)];
    const calls = facts
      .filter((f) => f.scope === scope)
      .flatMap((f) => (f.results.find((r) => r.name === `${name}@`)?.results ?? []).map((r) => ({ file: f.file, r })));
    const failing = calls.find(({ r }) => r !== null && r.slice(2).some((d) => d === '!' || (!/\(#\d+\)$/.test(d) && !settles(d))));
    return {
      fn,
      ...(paramName && paramName !== '_' ? { param: paramName } : {}),
      ...(failing?.r ? { call: { file: failing.file, line: Number(failing.r[0]), arg: failing.r[1] } } : {}),
    };
  };
  for (const name of names) {
    const found = visit(name);
    if (found) return found;
  }
  return null;
}
