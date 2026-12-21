/**
 * Spec 70 Item 4 (2a) — the per-file `go-package-bindings` producer.
 *
 * Projects `buildGoFileBindings` (goResolution.ts) — the exact per-file half of
 * the legacy `buildGoPackageBindings` — onto the serializable package-scope
 * symbol set the cross-file receiver-provenance fixed point groups by directory
 * and merges first-wins. Using the exact legacy extractor (not a
 * re-implementation) makes the per-file binding set byte-identical by
 * construction, so the parity assertion in step 2.5 is a diff of the wiring, not
 * of the extraction.
 */

import { dirname } from 'node:path';
import type { AstFile, GoInterfaceMethods, GoPackageBindingFact, GoPackageBinding } from './types.js';
import { buildGoFileBindings, rawImportMap } from '../languages/go/goResolution.js';
import { goBuiltSqlText, goDeclarationResults, type GoSyntaxNode } from '../languages/go/goSqlSafety.js';
import { validatorTokenVerdict } from '../languages/go/goIdentifierGuards.js';
import { getRawNode } from '../languages/tree-sitter/rawNode.js';

/** What a Go package declares that SQL built in it can rely on. */
export interface GoPackageSurface {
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
export function goPackageSurfaceByFile(facts: readonly GoPackageBindingFact[]): Map<string, GoPackageSurface> {
  const byDir = new Map<string, { constants: Set<string>; results: Map<string, Array<readonly string[] | null>>; constantSql: Map<string, string>; errorResults: Map<string, number> }>();
  for (const fact of facts) {
    let surface = byDir.get(fact.scope);
    if (!surface) byDir.set(fact.scope, (surface = { constants: new Set(), results: new Map(), constantSql: new Map(), errorResults: new Map() }));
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
  const byFile = new Map<string, GoPackageSurface>();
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
 * @param surfaceByFile - From {@link goPackageSurfaceByFile}.
 * @returns True when every name is proven value-free by the file's package.
 */
export function settledBySiblingConstants(
  file: string,
  names: readonly string[],
  surfaceByFile: ReadonlyMap<string, GoPackageSurface>,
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

/** Each top-level interface type, with the methods and types it lists. */
function goInterfaces(root: ReturnType<typeof getRawNode>): GoInterfaceMethods[] {
  const out: GoInterfaceMethods[] = [];
  for (const declaration of root.namedChildren) {
    if (declaration?.type !== 'type_declaration') continue;
    for (const spec of declaration.namedChildren) {
      const body = spec?.childForFieldName('type');
      const name = spec?.childForFieldName('name')?.text;
      if (!name || body?.type !== 'interface_type') continue;
      const methods: string[] = [];
      const embeds: string[] = [];
      for (const member of body.namedChildren) {
        if (member?.type === 'method_elem') methods.push(member.childForFieldName('name')?.text ?? '');
        else if (member?.type === 'type_elem') embeds.push(member.text);
      }
      out.push({ name, methods, embeds });
    }
  }
  return out;
}

/**
 * One Go file's package-scope declarations as a single `GoPackageBindingFact`.
 *
 * @param file - The parsed Go file whose package-scope bindings are projected.
 * @returns A one-element array carrying the file's `{name, binding}` pairs, or
 *   `[]` for a non-Go file. (`*_test.go` files are excluded by the default
 *   `excludePaths` glob, not here.)
 */
export function extractGoPackageBindings(file: AstFile): GoPackageBindingFact[] {
  if (file.adapter.name !== 'go') return [];

  const bindings: GoPackageBinding[] = [...buildGoFileBindings(file.ast).entries()].map(
    ([name, binding]) => ({ name, binding }),
  );
  const root = getRawNode(file.ast.root) as unknown as GoSyntaxNode;
  const declared = goDeclarationResults(root);
  const results = [...declared].map(([name, verdicts]) => ({ name, results: verdicts }));
  const rawRoot = getRawNode(file.ast.root);
  return [{
    file: file.file,
    scope: dirname(file.file),
    bindings,
    results,
    constantSql: goConstantSql(root),
    errorResults: goErrorResultFunctions(root),
    imports: [...rawImportMap(rawRoot)].map(([name, source]) => ({ name, source })),
    interfaces: goInterfaces(rawRoot),
  }];
}

/**
 * The file's top-level functions whose last result is `error`, with their
 * result count: `func load(p string) (Item, error)` → `{load, 2}`. Methods are
 * left out (a call site does not know its receiver's type).
 *
 * @param root The file's `source_file` node.
 * @returns Name and result count per such function.
 */
function goErrorResultFunctions(root: GoSyntaxNode): { name: string; count: number }[] {
  const out: { name: string; count: number }[] = [];
  for (const decl of root.namedChildren) {
    if (decl?.type !== 'function_declaration') continue;
    const name = decl.childForFieldName('name')?.text;
    const result = decl.childForFieldName('result');
    if (!name || !result) continue;
    if (result.type !== 'parameter_list') {
      if (result.text === 'error') out.push({ name, count: 1 });
      continue;
    }
    let count = 0;
    let lastType = '';
    for (const p of result.namedChildren) {
      if (p?.type !== 'parameter_declaration') continue;
      count += Math.max(1, p.namedChildren.filter((c) => c?.type === 'identifier').length);
      lastType = p.childForFieldName('type')?.text ?? '';
    }
    if (lastType === 'error') out.push({ name, count });
  }
  return out;
}

/**
 * The SQL text of each package-level constant declared one name to one value
 * (`const scope = "org_id = $1"`, or built from other constants with `+`), so
 * a query in a sibling file reads it as its own text.
 *
 * @param root The file's `source_file` node.
 * @returns Name and SQL text per such constant.
 */
function goConstantSql(root: GoSyntaxNode): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  for (const decl of root.namedChildren) {
    if (decl?.type !== 'const_declaration') continue;
    for (const spec of decl.namedChildren) {
      if (spec?.type !== 'const_spec') continue;
      const names = spec.namedChildren.filter((c) => c?.type === 'identifier');
      const values = spec.childForFieldName('value')?.namedChildren ?? [];
      if (names.length !== 1 || values.length !== 1 || !names[0] || !values[0]) continue;
      const text = goBuiltSqlText(values[0], 0, true);
      if (text !== null) out.push({ name: names[0].text, text });
    }
  }
  return out;
}
