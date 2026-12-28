/**
 * Resolve a TypeScript-family call to the functions it reaches, by what the
 * caller's file declares and imports — never by the name alone across files:
 *
 * - a bare call (`load(id)`) reaches a function the caller's file declares,
 *   or the export an import binds the name to (`import { load } from './x'`,
 *   aliases and default imports included);
 * - a namespace call (`repo.find(id)`, recorded as `./repo#repo.find`) reaches
 *   that module's export;
 * - a call through `this` reaches the method of the caller's own class.
 *
 * A call on any other value (`svc.load(id)`) names no type, so it resolves to
 * nothing rather than to every method sharing the name.
 */

import type { CallResolver } from '../languageSupportTypes.js';
import type { ExportSymbolFact, ImportSpecifiersFact } from '../../facts/imports.js';
import type { FunctionIndexFact } from '../../facts/functionIndex.js';
import { inRepoFileSet } from '../receiverResolution.js';
import { resolveSpecifier } from './specifierResolution.js';

const TS_FAMILY = new Set(['typescript', 'javascript']);

/** The local name an import binds, and what it names in its module. */
interface Binding {
  readonly source: string;
  readonly imported: string | 'default';
}

/**
 * Build the TypeScript-family call resolver for one run.
 *
 * @param functions - The run's function index.
 * @param imports - The run's import statements.
 * @param exports - The run's export symbols (for a default import's name).
 * @param projectRoot - The audited root, for alias specifiers.
 * @returns The resolver; it returns nothing for a caller outside the TS family.
 */
export function buildTsCallResolver(
  functions: readonly FunctionIndexFact[],
  imports: readonly ImportSpecifiersFact[],
  exports: readonly ExportSymbolFact[],
  projectRoot: string,
): CallResolver {
  const ts = functions.filter((f) => TS_FAMILY.has(f.language));
  const plainByFile = new Map<string, Map<string, FunctionIndexFact[]>>();
  const methodsByClass = new Map<string, FunctionIndexFact[]>();
  for (const fn of ts) {
    if (fn.receiver) {
      const key = `${fn.file}\0${fn.receiver.type}\0${fn.name}`;
      const list = methodsByClass.get(key);
      if (list) list.push(fn);
      else methodsByClass.set(key, [fn]);
      continue;
    }
    let names = plainByFile.get(fn.file);
    if (!names) plainByFile.set(fn.file, (names = new Map()));
    const list = names.get(fn.name);
    if (list) list.push(fn);
    else names.set(fn.name, [fn]);
  }

  const bindings = new Map<string, Map<string, Binding>>();
  for (const imp of imports) {
    let local = bindings.get(imp.file);
    if (!local) bindings.set(imp.file, (local = new Map()));
    for (const s of imp.specifiers) {
      if (s.isNamespace) continue;
      local.set(s.alias ?? s.name, { source: imp.source, imported: s.isDefault ? 'default' : s.name });
    }
  }
  // Each file's exported names to the local bindings they export: `export { check as assertId }`
  // maps assertId to check; `export default run` and `export { run as default }` map default to run.
  const localOf = new Map<string, Map<string, string>>();
  for (const e of exports) {
    if (e.source || e.name === '*') continue;
    const names = localOf.get(e.file) ?? new Map<string, string>();
    names.set(e.isDefault ? 'default' : (e.exported ?? e.name), e.name);
    localOf.set(e.file, names);
  }

  const files = inRepoFileSet(new Set(ts.map((f) => f.file)), { projectRoot });
  const exported = (source: string, from: string, name: string | 'default'): FunctionIndexFact[] => {
    const target = resolveSpecifier(source, from, files, projectRoot);
    if (target.kind !== 'in-repo') return [];
    const declared = localOf.get(target.path)?.get(name) ?? (name === 'default' ? undefined : name);
    if (!declared) return [];
    return (plainByFile.get(target.path)?.get(declared) ?? []).filter((f) => f.isExported);
  };

  return (call, caller) => {
    if (!TS_FAMILY.has(caller.language)) return [];
    const hash = call.indexOf('#');
    if (hash > 0) {
      // `./repo#repo.find`: a namespace import's member.
      return exported(call.slice(0, hash), caller.file, call.slice(call.lastIndexOf('.') + 1));
    }
    if (call.includes('.')) return [];
    const own = caller.receiver ? methodsByClass.get(`${caller.file}\0${caller.receiver.type}\0${call}`) ?? [] : [];
    const local = plainByFile.get(caller.file)?.get(call) ?? [];
    if (own.length > 0 || local.length > 0) return [...own, ...local];
    const binding = bindings.get(caller.file)?.get(call);
    return binding ? exported(binding.source, caller.file, binding.imported) : [];
  };
}
