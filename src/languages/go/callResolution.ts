/**
 * Resolve a Go call to the project functions it can run, by declared types.
 *
 * `s.Store.Get(…)` inside `func (s *Service) …` is followed through the type
 * `Service` declares for `Store` to the package that type lives in; a call on
 * an interface-typed field reaches that method on the types that implement the
 * whole interface, in the interface's own package if any do, else anywhere in
 * the project (a generated RPC client's interface is also satisfied by the
 * server's handler, which the client does not call in-process); `store.Get(…)` follows the file's import.
 * `t.query(…)` on a parameter or local the function's code types (`t *timed`,
 * `t := &timed{…}`, `t := newTimed(…)` with a declared `*timed` result) is
 * followed like a call through the receiver; a local whose own type is an
 * interface stays unresolved. A call whose root is none of these (an untyped
 * local, a call's result) names nothing provable here and resolves to no
 * function — never to a function that merely shares its name.
 */

import { isGoTestFile } from './goFiles.js';
import { dirname } from 'node:path';
import { resolveGoImport, type GoModule } from './goModules.js';
import { firstReturnType } from './goResolution.js';
import type { CallResolver } from '../languageSupportTypes.js';
import type { FunctionIndexFact, GoArity } from '../../facts/functionIndex.js';
import type { GoInterfaceMethods, GoPackageBindingFact } from '../../facts/packageBindings.js';

/** The project functions one call, made inside `caller`, can run. */
export type GoCallResolver = CallResolver;

/** A named type, by the directory of the package declaring it. */
interface TypeRef {
  readonly dir: string;
  readonly type: string;
}

/** One package's declared types, merged across its files. */
interface PackageTypes {
  /** `Type.field` → the field's type text, its import path, and its file. */
  readonly fields: Map<string, { typeText: string; source?: string; file: string }>;
  readonly interfaces: Map<string, GoInterfaceMethods>;
  /** Concrete type → method name → its declarations. */
  readonly methods: Map<string, Map<string, FunctionIndexFact[]>>;
  /** Plain function name → its declarations. */
  readonly functions: Map<string, FunctionIndexFact[]>;
}

const IDENTIFIER = /^[A-Za-z_]\w*$/;

/** A named type, optionally a pointer, package-qualified or instantiated:
 *  `*store.Store`, `Driver`, `List[T]`. Slices, maps and funcs do not match. */
const NAMED_TYPE = /^\**(?:([A-Za-z_]\w*)\.)?([A-Za-z_]\w*)(?:\[.*\])?$/;

/** Append to a list held in a map. */
function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/** Group the run's Go declarations by package directory. */
function packagesByDir(
  functions: readonly FunctionIndexFact[],
  bindings: readonly GoPackageBindingFact[],
): Map<string, PackageTypes> {
  const packages = new Map<string, PackageTypes>();
  const at = (file: string): PackageTypes => {
    const dir = dirname(file);
    let pkg = packages.get(dir);
    if (!pkg) packages.set(dir, (pkg = { fields: new Map(), interfaces: new Map(), methods: new Map(), functions: new Map() }));
    return pkg;
  };
  for (const { file, bindings: declared, interfaces } of bindings) {
    const pkg = at(file);
    for (const { name, binding } of declared) {
      if (binding.kind !== 'field' || !binding.typeText || pkg.fields.has(name)) continue;
      pkg.fields.set(name, { typeText: binding.typeText, source: binding.source, file });
    }
    for (const iface of interfaces) pkg.interfaces.set(iface.name, iface);
  }
  // The registry hands this resolver only Go's functions.
  for (const fn of functions) {
    const pkg = at(fn.file);
    if (!fn.receiver) {
      push(pkg.functions, fn.name, fn);
      continue;
    }
    let methods = pkg.methods.get(fn.receiver.type);
    if (!methods) pkg.methods.set(fn.receiver.type, (methods = new Map()));
    push(methods, fn.name, fn);
  }
  return packages;
}

/**
 * Type a caller's parameters and locals from what its code proves
 * (`FunctionIndexFact.goLocals`): a declared or built type is read where the
 * caller wrote it; a constructor's result is read from its declared result,
 * where that function is declared.
 *
 * @param bindings - The run's `go-package-bindings` fact (each plain function's declared result).
 * @param importsByFile - Each file's import name → source.
 * @param packageDir - Maps an import source, read in a file, to its package directory.
 * @returns The named type a caller's `name` holds, or null when unproven.
 */
function buildLocalTypes(
  bindings: readonly GoPackageBindingFact[],
  importsByFile: ReadonlyMap<string, ReadonlyMap<string, string>>,
  packageDir: (source: string, importer: string) => string | null,
): (caller: FunctionIndexFact, name: string) => TypeRef | null {
  const results = new Map<string, Map<string, { text: string; file: string }>>();
  for (const { file, bindings: declared } of bindings) {
    for (const { name, binding } of declared) {
      if (binding.kind !== 'function' || !binding.returnTypeText) continue;
      let pkg = results.get(dirname(file));
      if (!pkg) results.set(dirname(file), (pkg = new Map()));
      if (!pkg.has(name)) pkg.set(name, { text: binding.returnTypeText, file });
    }
  }

  /** The named type a type text written in `file` refers to. */
  const typeRef = (typeText: string, file: string): TypeRef | null => {
    const named = typeText.match(NAMED_TYPE);
    if (!named) return null;
    if (!named[1]) return { dir: dirname(file), type: named[2] };
    const source = importsByFile.get(file)?.get(named[1]);
    const dir = source ? packageDir(source, file) : null;
    return dir ? { dir, type: named[2] } : null;
  };

  /** The package directory a constructor reference (`newT`, `pkg.New`) names. */
  const constructorDir = (from: string, file: string): { dir: string | null; name: string } => {
    const [first, second] = from.split('.');
    if (second === undefined) return { dir: dirname(file), name: first };
    const source = importsByFile.get(file)?.get(first);
    return { dir: source ? packageDir(source, file) : null, name: second };
  };

  return (caller, name) => {
    const local = caller.goLocals?.[name];
    if (!local) return null;
    if ('type' in local) return typeRef(local.type, caller.file);
    const { dir, name: fn } = constructorDir(local.from, caller.file);
    const result = dir ? results.get(dir)?.get(fn) : undefined;
    return result ? typeRef(firstReturnType(result.text), result.file) : null;
  };
}

/**
 * Build the run's Go call resolver.
 *
 * @param functions - The run's `function-index` fact.
 * @param bindings - The run's `go-package-bindings` fact.
 * @param modules - The corpus's Go modules, which map import paths to packages.
 * @returns The resolver.
 */
export function buildGoCallResolver(
  functions: readonly FunctionIndexFact[],
  bindings: readonly GoPackageBindingFact[],
  modules: readonly GoModule[],
): GoCallResolver {
  const packages = packagesByDir(functions, bindings);
  const importsByFile = new Map(bindings.map((b) => [b.file, new Map(b.imports.map((i) => [i.name, i.source]))]));
  const filesByDir = new Map<string, string[]>();
  for (const { file } of bindings) push(filesByDir, dirname(file), file);

  const packageDir = (source: string, importer: string): string | null => {
    const [file] = resolveGoImport(source, modules, filesByDir, importer);
    return file ? dirname(file) : null;
  };

  const localType = buildLocalTypes(bindings, importsByFile, packageDir);

  const fieldType = (owner: TypeRef, field: string): TypeRef | null => {
    const declared = packages.get(owner.dir)?.fields.get(`${owner.type}.${field}`);
    const named = declared?.typeText.match(NAMED_TYPE);
    if (!declared || !named) return null;
    if (!named[1]) return { dir: owner.dir, type: named[2] };
    const dir = declared.source ? packageDir(declared.source, declared.file) : null;
    return dir ? { dir, type: named[2] } : null;
  };

  /** Every method an interface requires, with its parameter and result
   *  counts when read, or null when it embeds one this package does not
   *  declare (its full method set is then unknown). */
  const requiredMethods = (owner: TypeRef, seen: ReadonlySet<string> = new Set()): Map<string, GoArity | undefined> | null => {
    const iface = packages.get(owner.dir)?.interfaces.get(owner.type);
    if (!iface) return null;
    const required = new Map(iface.methods.map((m) => [m, iface.arity?.[m]] as const));
    for (const embedded of iface.embeds) {
      if (seen.has(embedded)) continue;
      const inherited = requiredMethods({ dir: owner.dir, type: embedded }, new Set([...seen, owner.type]));
      if (!inherited) return null;
      for (const [m, arity] of inherited) required.set(m, arity);
    }
    return required;
  };

  /** Whether a type's methods named `method` can be the one the interface
   *  requires: Go requires identical signatures, so different parameter or
   *  result counts or types rule a method out; unread ones do not. */
  const fits = (candidates: readonly FunctionIndexFact[] | undefined, want: GoArity | undefined): boolean =>
    (candidates ?? []).some((fn) => {
      const got = fn.receiver?.arity;
      if (!want || !got) return true;
      if (got.parameters !== want.parameters || got.results !== want.results) return false;
      const gotTypes = got.types;
      return !want.types || !gotTypes || want.types.every((t, i) => t === gotTypes[i]);
    });

  const implementations = new Map<string, readonly FunctionIndexFact[]>();
  // Go builds a `_test.go` file only into its package's tests, so a type
  // declared there can't stand behind an interface anywhere else.
  const implementedBy = (iface: TypeRef, method: string, inTest: boolean): readonly FunctionIndexFact[] => {
    const key = `${iface.dir}\0${iface.type}\0${method}\0${inTest}`;
    const known = implementations.get(key);
    if (known) return known;
    const required = requiredMethods(iface);
    const found: FunctionIndexFact[] = [];
    if (required?.has(method)) {
      const from = (pkg: PackageTypes): void => {
        for (const methods of pkg.methods.values()) {
          if (![...required].every(([m, arity]) => fits(methods.get(m), arity))) continue;
          found.push(...(methods.get(method) ?? []).filter((fn) => inTest || !isGoTestFile(fn.file)));
        }
      };
      const home = packages.get(iface.dir);
      if (home) from(home);
      if (found.length === 0) for (const pkg of packages.values()) from(pkg);
    }
    implementations.set(key, found);
    return found;
  };

  /** Follow `root.field….method` from the root's type through its fields' declared types to the method. */
  const through = (root: TypeRef, path: readonly string[], caller: FunctionIndexFact): readonly FunctionIndexFact[] => {
    let owner: TypeRef | null = root;
    for (const field of path.slice(1, -1)) owner = owner && fieldType(owner, field);
    if (!owner) return [];
    const name = path[path.length - 1];
    return packages.get(owner.dir)?.methods.get(owner.type)?.get(name) ?? implementedBy(owner, name, isGoTestFile(caller.file));
  };

  return (call, caller) => {
    const path = call.split('.');
    if (!path.every((part) => IDENTIFIER.test(part))) return [];
    const dir = dirname(caller.file);
    const name = path[path.length - 1];
    if (path.length === 1) return packages.get(dir)?.functions.get(name) ?? [];

    if (caller.receiver?.name === path[0]) return through({ dir, type: caller.receiver.type }, path, caller);

    const local = localType(caller, path[0]);
    if (local) {
      if (path.length === 2 && packages.get(local.dir)?.interfaces.has(local.type)) return [];
      return through(local, path, caller);
    }

    const source = path.length === 2 ? importsByFile.get(caller.file)?.get(path[0]) : undefined;
    const imported = source ? packageDir(source, caller.file) : null;
    return (imported && packages.get(imported)?.functions.get(name)) || [];
  };
}
