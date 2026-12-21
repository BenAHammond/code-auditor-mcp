/**
 * Calls to an API its own declaration marks deprecated — the training-data API
 * an agent reaches for after it was superseded (`ioutil.ReadFile`).
 *
 * The authorities: typescript-eslint `no-deprecated` (a JSDoc `@deprecated`
 * tag on the resolved declaration) and staticcheck SA1019 (a Go `Deprecated:`
 * doc paragraph). The Go standard library's deprecations are generated from the
 * toolchain's own source (`scripts/generate-go-stdlib-deprecated.mjs`); in-repo
 * declarations are read from the imported module's source, so an audit of only
 * the changed caller still sees the unchanged declaration. A call inside the
 * declaring file or package is not judged (SA1019 exempts same-package uses).
 */
import * as path from 'path';
import { readFileSync, readdirSync } from 'fs';
import type { ASTNode } from '../languages/types.js';
import stdlibDeprecated from '../languages/go/stdlib-deprecated.json' with { type: 'json' };
import { parseGoModulePath } from '../languages/go/goModules.js';

/** One call of a binding imported from another module. */
export interface ImportedCall {
  /** The name the declaring module exports (`default` for a default import). */
  imported: string;
  /** The import specifier (TS) or import path (Go). */
  specifier: string;
  /** The call as written, e.g. `ioutil.ReadFile` or `getUser`. */
  construct: string;
  line: number;
  column: number;
}

const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);
const unquote = (s: string): string => s.replace(/^[`'"]|[`'"]$/g, '');

/** Every node under `n`, depth first. */
function* nodes(n: ASTNode): Generator<ASTNode> {
  yield n;
  for (const c of n.children ?? []) yield* nodes(c);
}

/**
 * TS/JS local name → {imported, specifier} for named and default imports of relative modules.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns Each imported binding's exported name and module specifier.
 */
export function tsBindings(root: ASTNode, source: string): Map<string, { imported: string; specifier: string }> {
  const out = new Map<string, { imported: string; specifier: string }>();
  for (const stmt of root.children ?? []) {
    if (stmt.type !== 'import_statement') continue;
    const from = stmt.children?.find((c) => c.type === 'string');
    const specifier = from ? unquote(textOf(source, from)) : '';
    if (!specifier.startsWith('.')) continue;
    for (const n of nodes(stmt)) {
      if (n.type === 'import_specifier') {
        const ids = (n.children ?? []).filter((c) => c.type === 'identifier');
        if (ids.length) out.set(textOf(source, ids[ids.length - 1]), { imported: textOf(source, ids[0]), specifier });
      } else if (n.type === 'import_clause') {
        const def = n.children?.find((c) => c.type === 'identifier');
        if (def) out.set(textOf(source, def), { imported: 'default', specifier });
      }
    }
  }
  return out;
}

/** Go package name in scope → import path (an explicit alias, else the path's last element). */
function goBindings(root: ASTNode, source: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of nodes(root)) {
    if (n.type !== 'import_spec') continue;
    const pathNode = n.children?.find((c) => /string/.test(c.type));
    if (!pathNode) continue;
    const importPath = unquote(textOf(source, pathNode));
    const alias = n.children?.find((c) => c.type === 'package_identifier');
    const name = alias ? textOf(source, alias) : importPath.split('/').filter((s) => !/^v\d+$/.test(s)).pop() ?? importPath;
    if (name !== '_' && name !== '.') out.set(name, importPath);
  }
  return out;
}

/**
 * Every call (and TS `new`) of a binding imported from another module.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @param language - The file's language.
 * @returns The calls, in source order.
 */
export function findImportedCalls(root: ASTNode, source: string, language: string): ImportedCall[] {
  const out: ImportedCall[] = [];
  if (language === 'go') {
    const pkgs = goBindings(root, source);
    for (const n of nodes(root)) {
      if (n.type !== 'call_expression') continue;
      const callee = n.children?.[0];
      if (callee?.type !== 'selector_expression') continue;
      const [operand, , field] = callee.children ?? [];
      const importPath = operand?.type === 'identifier' ? pkgs.get(textOf(source, operand)) : undefined;
      if (!importPath || !field) continue;
      out.push({ imported: textOf(source, field), specifier: importPath, construct: textOf(source, callee), line: n.location.start.line, column: n.location.start.column + 1 });
    }
    return out;
  }
  const bindings = tsBindings(root, source);
  for (const n of nodes(root)) {
    if (n.type !== 'call_expression' && n.type !== 'new_expression') continue;
    const callee = n.type === 'new_expression' ? n.children?.find((c) => c.type === 'identifier') : n.children?.[0];
    if (callee?.type !== 'identifier') continue;
    const bound = bindings.get(textOf(source, callee));
    if (bound) out.push({ ...bound, construct: textOf(source, callee), line: n.location.start.line, column: n.location.start.column + 1 });
  }
  return out;
}

/** Strips Go doc link brackets: `[os.ReadFile]` → `os.ReadFile`. */
const plainDoc = (s: string): string => s.replace(/\[([^\]]+)\]/g, '$1');

const GO_STDLIB = stdlibDeprecated as { packages: Record<string, string>; functions: Record<string, Record<string, string>> };
/** The suffixes a relative TS/JS module specifier may resolve to on disk, in lookup order. */
export const TS_EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js'];

/**
 * Reads a file.
 * @param p - The file's path.
 * @returns Its text, or null when it cannot be read.
 */
export function readText(p: string): string | null {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Resolves imported calls to the deprecation notes of their declarations,
 * caching each declaring module.
 */
export class DeprecationResolver {
  private readonly tsNotes = new Map<string, Map<string, string> | null>();
  private readonly goNotes = new Map<string, Map<string, string>>();
  private readonly goMods = new Map<string, { dir: string; module: string } | null>();

  /**
   * The deprecation note of the declaration an imported call resolves to.
   * @param file - The calling file's absolute path.
   * @param call - The imported call.
   * @param language - The calling file's language.
   * @returns The note (possibly empty), or null when the declaration is not deprecated.
   */
  noteFor(file: string, call: ImportedCall, language: string): string | null {
    return language === 'go' ? this.goNote(file, call) : this.tsNote(file, call);
  }

  private tsNote(file: string, call: ImportedCall): string | null {
    const base = path.resolve(path.dirname(file), call.specifier.replace(/\.(m?js|jsx)$/, ''));
    for (const ext of TS_EXTENSIONS) {
      const target = base + ext;
      if (target === file) return null;
      const notes = this.tsDeclarations(target);
      if (notes) return notes.get(call.imported) ?? null;
    }
    return null;
  }

  /** `@deprecated` notes of a module's exported declarations, or null when it cannot be read. */
  private tsDeclarations(target: string): Map<string, string> | null {
    if (this.tsNotes.has(target)) return this.tsNotes.get(target) ?? null;
    const source = readText(target);
    let notes: Map<string, string> | null = null;
    if (source !== null) {
      notes = new Map();
      const decl = /\/\*\*((?:(?!\*\/)[\s\S])*)\*\/\s*export\s+(default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|const|let|var|class|abstract\s+class)\s*([\w$]*)/g;
      for (const m of source.matchAll(decl)) {
        const tag = /@deprecated\b([^@]*)/.exec(m[1]);
        if (!tag) continue;
        const note = tag[1].replace(/^\s*\*\s?/gm, ' ').replace(/\s+/g, ' ').trim();
        notes.set(m[2] ? 'default' : m[3], note);
      }
    }
    this.tsNotes.set(target, notes);
    return notes;
  }

  private goNote(file: string, call: ImportedCall): string | null {
    const std = GO_STDLIB.functions[call.specifier]?.[call.imported] ?? GO_STDLIB.packages[call.specifier];
    if (std !== undefined) return plainDoc(std);
    const mod = this.goModule(path.dirname(file));
    if (!mod || !call.specifier.startsWith(`${mod.module}/`)) return null;
    const dir = path.join(mod.dir, call.specifier.slice(mod.module.length + 1));
    if (dir === path.dirname(file)) return null;
    return this.goDeclarations(dir).get(call.imported) ?? null;
  }

  /** `Deprecated:` notes of a Go package directory's exported functions. */
  private goDeclarations(dir: string): Map<string, string> {
    const hit = this.goNotes.get(dir);
    if (hit) return hit;
    const notes = new Map<string, string>();
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.go') && !f.endsWith('_test.go'));
    } catch {
      // no such package directory
    }
    for (const f of files) {
      const source = readText(path.join(dir, f)) ?? '';
      for (const m of source.matchAll(/((?:^[ \t]*\/\/.*\n)+)func\s+([A-Z]\w*)\s*[[(]/gm)) {
        const doc = m[1].replace(/^[ \t]*\/\/ ?/gm, '');
        const para = doc.split(/\n\s*\n/).map((p) => p.trim()).find((p) => p.startsWith('Deprecated:'));
        if (para) notes.set(m[2], plainDoc(para.slice('Deprecated:'.length).replace(/\s+/g, ' ').trim()));
      }
    }
    this.goNotes.set(dir, notes);
    return notes;
  }

  /** The nearest go.mod's directory and module path, from `dir` upward. */
  private goModule(dir: string): { dir: string; module: string } | null {
    if (this.goMods.has(dir)) return this.goMods.get(dir) ?? null;
    const text = readText(path.join(dir, 'go.mod'));
    const module = text === null ? null : parseGoModulePath(text);
    const parent = path.dirname(dir);
    const result = module ? { dir, module } : parent === dir ? null : this.goModule(parent);
    this.goMods.set(dir, result);
    return result;
  }
}

/**
 * The imported calls whose declarations are marked deprecated, each with its
 * note. The declaring modules are read here, in the producer layer, so the
 * deprecated-call rule judges plain data.
 * @param calls - The imported-call facts of every file.
 * @param projectRoot - The audited project's root; fact paths resolve against it.
 * @returns The deprecated calls, in fact order.
 */
export function deprecatedCallNotes<C extends ImportedCall & { file: string; language: string }>(
  calls: readonly C[],
  projectRoot: string,
): Array<C & { note: string }> {
  const resolver = new DeprecationResolver();
  const out: Array<C & { note: string }> = [];
  for (const c of calls) {
    const note = resolver.noteFor(path.resolve(projectRoot, c.file), c, c.language);
    if (note !== null) out.push({ ...c, note });
  }
  return out;
}
