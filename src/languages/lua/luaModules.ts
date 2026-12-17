/**
 * How Lua files load each other — the module-graph reading over a tree-sitter-lua
 * tree, plus the resolution of what a file loads to the files of the tree.
 *
 * Lua has no import statement. A file reaches another in one of three ways:
 *
 *   1. `require("lib.b")` — resolved like Lua's default `package.path`
 *      (`./?.lua;./?/init.lua`): dots become directory separators, and the
 *      search starts at the working directory (the project root), not at the
 *      requiring file. Test runners add their own search roots (busted's
 *      `lpath`), so a specifier that matches no root resolves to the one file
 *      whose path ends with it, when there is exactly one.
 *   2. A World of Warcraft addon's `.toc` file list: the client loads every
 *      listed file, in order, and follows `<Script file=…>` / `<Include file=…>`
 *      in listed `.xml` files. A listed file is an entry point, like a
 *      package.json entry — nothing needs to `require` it.
 *   3. The addon namespace table. The client calls every file of an addon with
 *      `(addonName, ns)`; files read it with `local _, ns = ...` and share
 *      code by publishing tables into it (`local Method = {}; ns.Method = Method`)
 *      and reading them back (`local Method = ns.Method`, or `ns.Value.mob()`).
 *      This is how a call in one file reaches a function defined in another, so
 *      call edges are resolved through it: a call's namespace path
 *      (`ns.Method.perKill`) is matched to the function a file published under
 *      that path (`Method.perKill`).
 *
 * The syntax readings here are pure functions over raw tree-sitter nodes; the
 * `.toc` reader is the one part that reads the disk (manifests are not parsed
 * files — discovery does not know the `.toc` extension).
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { Node as TreeSitterNode } from 'web-tree-sitter';
import { luaVariablePath, type LuaFunctionEntry } from './luaSyntax.js';

/** A `require` with a literal module name. */
export interface LuaRequire {
  specifier: string;
  line: number;
}

/** A `require` whose argument is computed — its target cannot be resolved. */
export interface LuaComputedRequire {
  expression: string;
  line: number;
}

/** One call inside a function: the callee as written, and its line. */
export interface LuaCallSite {
  callee: string;
  line: number;
}

/** The call edges of one function, as the index stores them in its metadata. */
export interface LuaFunctionLinks {
  /** Distinct callees as written (`Method.perKill`, `ns.Value.mob`, `obj:m`). */
  functionCalls: string[];
  /** Every call with its line, in source order. */
  callSites: LuaCallSite[];
  /** Written callee → its addon-namespace path, for a callee reached through `ns`. */
  namespaceCalls: Record<string, string>;
  /** The namespace paths this function is published under (`ns.Method.perKill`). */
  callAliases: string[];
}

/** One file's module reading. */
export interface LuaModuleReading {
  requires: LuaRequire[];
  computedRequires: LuaComputedRequire[];
  /** True when the chunk exposes something to other files (see {@link readLuaModule}). */
  exposes: boolean;
  /**
   * The addon-namespace paths this file defines: every non-local assignment
   * target and non-local function name that resolves into `ns`
   * (`ns.Prices`, `ns.Prices.value`, `ns.db.prices`), anywhere in the file. Sorted.
   */
  publishes: string[];
  /**
   * Every addon-namespace path this file reads, whether it calls, references or aliases it:
   * `ns.Value.invalidate()`, `price = ns.Prices.value`, `local M = ns.Method`.
   * Each index expression and each of its table prefixes counts, so `ns.Prices.value`
   * also gives `ns.Prices`. Sorted.
   */
  uses: string[];
  /** The call edges of one of the file's functions. */
  linksOf(fn: LuaFunctionEntry): LuaFunctionLinks;
}

/** The canonical root of every addon-namespace path, whatever the file names its local. */
const NS = 'ns';

/** `local function f` — the declaration opens with the `local` keyword. */
function isLocalDeclaration(node: TreeSitterNode): boolean {
  return node.children[0]?.type === 'local';
}

function walk(node: TreeSitterNode, visit: (n: TreeSitterNode) => void): void {
  visit(node);
  for (const c of node.namedChildren) walk(c, visit);
}

/** The first named, non-comment child of a node. */
function firstOperand(node: TreeSitterNode | null): TreeSitterNode | null {
  return node?.namedChildren.find((c) => c.type !== 'comment') ?? null;
}

/**
 * Read a `require(…)` call. `require "x"` and `require [[x]]` are the same call.
 *
 * @param call - A `function_call` node.
 * @returns The literal module name, the computed argument's text, or null when
 *   the call is not a `require`.
 */
function readRequire(call: TreeSitterNode): { specifier: string } | { expression: string } | null {
  const name = call.childForFieldName('name');
  if (name?.type !== 'identifier' || name.text !== 'require') return null;
  const arg = firstOperand(call.childForFieldName('arguments'));
  if (!arg) return null;
  if (arg.type === 'string') {
    const content = arg.childForFieldName('content')?.text ?? '';
    if (content.length > 0) return { specifier: content };
  }
  return { expression: arg.text };
}

/** `a.b:c` → `['a', '.b:c']`; `a` → `['a', '']`. */
function splitRoot(written: string): [string, string] {
  const i = written.search(/[.:]/);
  return i < 0 ? [written, ''] : [written.slice(0, i), written.slice(i)];
}

/** The two lists of an assignment statement. */
function assignmentLists(stmt: TreeSitterNode): { targets: TreeSitterNode[]; values: TreeSitterNode[] } {
  const targets = stmt.namedChildren.find((c) => c.type === 'variable_list');
  const values = stmt.namedChildren.find((c) => c.type === 'expression_list');
  return {
    targets: targets?.namedChildren.filter((c) => c.type !== 'attribute' && c.type !== 'comment') ?? [],
    values: values?.namedChildren.filter((c) => c.type !== 'comment') ?? [],
  };
}

/** The chunk-level statements: `local` declarations, assignments, function declarations, `return`. */
interface ChunkScan {
  /** The local bound to the addon namespace (`ns` in `local _, ns = ...`), or null. */
  nsName: string | null;
  /** Local name → namespace path it stands for (`Method` → `ns.Method`). */
  prefixes: Map<string, string>;
  /** Every name the chunk declares `local`. */
  locals: Set<string>;
  /** Paths the chunk assigns to without `local` (`ns.Method`, `Global`, `M.x`). */
  assigned: string[];
  hasReturn: boolean;
}

function scanChunk(root: TreeSitterNode): ChunkScan {
  const scan: ChunkScan = { nsName: null, prefixes: new Map(), locals: new Set(), assigned: [], hasReturn: false };
  const statements = root.namedChildren;

  // Pass 1 — the namespace local (`local addonName, ns = ...`) and every local name.
  for (const st of statements) {
    if (st.type === 'return_statement') scan.hasReturn = true;
    if (st.type === 'function_declaration' && isLocalDeclaration(st)) {
      const n = st.childForFieldName('name');
      if (n?.type === 'identifier') scan.locals.add(n.text);
    }
    if (st.type !== 'variable_declaration') continue;
    const assign = st.namedChildren.find((c) => c.type === 'assignment_statement');
    const list = assign ? assignmentLists(assign) : { targets: st.namedChildren.filter((c) => c.type === 'identifier'), values: [] };
    for (const t of list.targets) if (t.type === 'identifier') scan.locals.add(t.text);
    if (list.values.length === 1 && list.values[0].type === 'vararg_expression' && list.targets.length >= 2) {
      const ns = list.targets[1];
      if (ns.type === 'identifier') scan.nsName = ns.text;
    }
  }

  // Pass 2 — aliases (`local Method = ns.Method`) and publications (`ns.Method = Method`),
  // in source order so an alias can build on an earlier one.
  for (const st of statements) {
    const isLocal = st.type === 'variable_declaration';
    const assign = isLocal ? st.namedChildren.find((c) => c.type === 'assignment_statement') : st.type === 'assignment_statement' ? st : null;
    if (!assign) continue;
    const { targets, values } = assignmentLists(assign);
    targets.forEach((target, i) => {
      const targetPath = luaVariablePath(target);
      if (!targetPath) return;
      const value = values[i];
      const valuePath = value ? luaVariablePath(value) : null;
      if (isLocal) {
        // `local Method = ns.Method` — the local stands for that namespace path.
        const nsPath = valuePath ? toNamespacePath(valuePath, scan) : null;
        if (nsPath && target.type === 'identifier') scan.prefixes.set(target.text, nsPath);
        return;
      }
      scan.assigned.push(targetPath);
      // `ns.Method = Method` — the local table is published under that path.
      const published = toNamespacePath(targetPath, scan);
      if (published && value?.type === 'identifier' && scan.locals.has(value.text) && !scan.prefixes.has(value.text)) {
        scan.prefixes.set(value.text, published);
      }
    });
  }
  return scan;
}

/**
 * The addon-namespace path a written path stands for, or null when it does not
 * start at the namespace (or a local standing for part of it).
 */
function toNamespacePath(written: string, scan: Pick<ChunkScan, 'nsName' | 'prefixes'>): string | null {
  const [root, rest] = splitRoot(written);
  if (scan.nsName !== null && root === scan.nsName) return NS + rest;
  const prefix = scan.prefixes.get(root);
  return prefix ? prefix + rest : null;
}

/** The node types a variable path is read from (see `luaVariablePath`). */
const PATH_NODES = new Set(['identifier', 'dot_index_expression', 'method_index_expression', 'bracket_index_expression']);

/** An index expression's field (`b` in `a.b`, `m` in `a:m`) — a key, not a variable read. */
function isIndexKey(node: TreeSitterNode): boolean {
  const parent = node.parent;
  if (!parent || !PATH_NODES.has(parent.type) || parent.type === 'identifier') return false;
  return parent.childForFieldName('table')?.id !== node.id;
}

/**
 * The addon-namespace paths a file defines and reads (see
 * {@link LuaModuleReading.publishes} / {@link LuaModuleReading.uses}).
 */
function readNamespacePaths(root: TreeSitterNode, scan: ChunkScan): { publishes: string[]; uses: string[] } {
  const publishes = new Set<string>();
  const uses = new Set<string>();
  const publish = (target: TreeSitterNode | null): void => {
    const written = luaVariablePath(target);
    const nsPath = written ? toNamespacePath(written, scan) : null;
    if (nsPath && nsPath !== NS) publishes.add(nsPath);
  };
  walk(root, (n) => {
    if (n.type === 'assignment_statement' && n.parent?.type !== 'variable_declaration') {
      for (const t of assignmentLists(n).targets) publish(t);
    } else if (n.type === 'function_declaration' && !isLocalDeclaration(n)) {
      publish(n.childForFieldName('name'));
    }
    if (!PATH_NODES.has(n.type) || isIndexKey(n)) return;
    const written = luaVariablePath(n);
    const nsPath = written ? toNamespacePath(written, scan) : null;
    if (nsPath && nsPath !== NS) uses.add(nsPath);
  });
  return { publishes: [...publishes].sort(), uses: [...uses].sort() };
}

/**
 * Read one Lua file's module structure: what it requires, whether it exposes
 * anything to other files, and the call edges of each of its functions.
 *
 * A chunk exposes something when it returns a value (a `require`-able module),
 * writes into the addon namespace, or defines a global (a non-local function or
 * assignment whose root is not a local). A chunk that only runs side effects on
 * locals exposes nothing, like a TypeScript file with no `export`.
 *
 * @param root - The tree's root (`chunk`) node.
 * @returns The file's module reading.
 */
export function readLuaModule(root: TreeSitterNode): LuaModuleReading {
  const scan = scanChunk(root);
  const requires: LuaRequire[] = [];
  const computedRequires: LuaComputedRequire[] = [];
  walk(root, (n) => {
    if (n.type !== 'function_call') return;
    const req = readRequire(n);
    if (!req) return;
    const line = n.startPosition.row + 1;
    if ('specifier' in req) requires.push({ specifier: req.specifier, line });
    else computedRequires.push({ expression: req.expression, line });
  });

  const writesOutside = (written: string): boolean => {
    const [rootName] = splitRoot(written);
    return toNamespacePath(written, scan) !== null || !scan.locals.has(rootName);
  };
  const globalFunction = root.namedChildren.some((st) => {
    if (st.type !== 'function_declaration' || isLocalDeclaration(st)) return false;
    const name = luaVariablePath(st.childForFieldName('name'));
    return name !== null && writesOutside(name);
  });
  const exposes = scan.hasReturn || globalFunction || scan.assigned.some(writesOutside);
  const { publishes, uses } = readNamespacePaths(root, scan);

  return {
    requires,
    computedRequires,
    exposes,
    publishes,
    uses,
    linksOf(fn: LuaFunctionEntry): LuaFunctionLinks {
      const callSites: LuaCallSite[] = [];
      const namespaceCalls: Record<string, string> = {};
      walk(fn.node, (n) => {
        if (n.type !== 'function_call' || readRequire(n)) return;
        const callee = luaVariablePath(n.childForFieldName('name'));
        if (!callee) return;
        callSites.push({ callee, line: n.startPosition.row + 1 });
        const nsPath = toNamespacePath(callee, scan);
        if (nsPath) namespaceCalls[callee] = nsPath;
      });
      const published = toNamespacePath(fn.name, scan);
      return {
        functionCalls: [...new Set(callSites.map((c) => c.callee))],
        callSites,
        namespaceCalls,
        callAliases: published ? [published] : [],
      };
    },
  };
}

/** The graph fields of a Lua function's index metadata (see {@link luaFunctionGraphMetadata}). */
export interface LuaFunctionGraphMetadata {
  functionCalls: string[];
  callSites?: LuaCallSite[];
  namespaceCalls?: Record<string, string>;
  callAliases?: string[];
  dependencies: string[];
}

/**
 * The graph fields of one Lua function's index metadata — the same object in the
 * audit's function-index rows and the `index sync` rows, so `calls:` and `dep:`
 * read one shape:
 *
 *   - `functionCalls` — the callees as written (the `function_calls` edges);
 *   - `callSites` — each call with its line;
 *   - `namespaceCalls` / `callAliases` — the addon-namespace paths that let the
 *     edge rebuild match `Method.perKill(…)` in one file to the `Method.perKill`
 *     another file published as `ns.Method`;
 *   - `dependencies` — the file's literal `require` names (the `dep:` operator).
 *
 * Empty namespace fields are omitted.
 *
 * @param module - The file's module reading.
 * @param fn - One of the file's functions.
 * @returns The metadata fields.
 */
export function luaFunctionGraphMetadata(module: LuaModuleReading, fn: LuaFunctionEntry): LuaFunctionGraphMetadata {
  const links = module.linksOf(fn);
  return {
    functionCalls: links.functionCalls,
    ...(links.callSites.length > 0 ? { callSites: links.callSites } : {}),
    ...(Object.keys(links.namespaceCalls).length > 0 ? { namespaceCalls: links.namespaceCalls } : {}),
    ...(links.callAliases.length > 0 ? { callAliases: links.callAliases } : {}),
    dependencies: [...new Set(module.requires.map((r) => r.specifier))],
  };
}

// ── Resolution ───────────────────────────────────────────────────────────────

const luaFilesByCorpus = new WeakMap<ReadonlySet<string>, string[]>();

function luaFilesOf(corpusFiles: ReadonlySet<string>): string[] {
  let files = luaFilesByCorpus.get(corpusFiles);
  if (!files) {
    files = [...corpusFiles].filter((f) => f.toLowerCase().endsWith('.lua')).map((f) => f.replace(/\\/g, '/'));
    luaFilesByCorpus.set(corpusFiles, files);
  }
  return files;
}

/**
 * Resolve a `require` module name to a file of the tree.
 *
 * Order: the project root (Lua's working directory), then each directory from
 * the requiring file up to the root, then the one corpus file whose path ends
 * with the module path — a test runner's or game's extra search root. A name
 * that matches nothing, or matches several files by suffix alone, is external
 * (a LuaRocks or engine module) and resolves to nothing.
 *
 * @param specifier - The module name (`lib.b`).
 * @param fromFile - The requiring file.
 * @param corpusFiles - Every file of the tree.
 * @param projectRoot - The project root ('' when unknown).
 * @returns The resolved file, or null.
 */
export function resolveLuaRequire(
  specifier: string,
  fromFile: string,
  corpusFiles: ReadonlySet<string>,
  projectRoot: string,
): string | null {
  const modulePath = specifier.replace(/\./g, '/');
  const candidates = [`${modulePath}.lua`, `${modulePath}/init.lua`];
  const dirs: string[] = [];
  if (projectRoot) dirs.push(projectRoot);
  for (let dir = path.dirname(fromFile); ; dir = path.dirname(dir)) {
    dirs.push(dir);
    if ((projectRoot && dir === projectRoot) || path.dirname(dir) === dir) break;
  }
  for (const dir of dirs) {
    for (const c of candidates) {
      const p = path.join(dir, c);
      if (corpusFiles.has(p)) return p;
    }
  }
  const luaFiles = luaFilesOf(corpusFiles);
  for (const c of candidates) {
    const matches = luaFiles.filter((f) => f.endsWith(`/${c}`));
    if (matches.length === 1) return matches[0];
  }
  return null;
}

/** One Lua file's module links, as the module-graph rules resolve them. */
export interface LuaModuleLinks {
  file: string;
  /** Namespace paths the file defines ({@link LuaModuleReading.publishes}). */
  publishes: readonly string[];
  /** Namespace paths the file reads ({@link LuaModuleReading.uses}). */
  uses: readonly string[];
  /** Literal `require` names. */
  requires: readonly string[];
}

/** `ns.A.b:c` → `['ns.A.b:c', 'ns.A.b', 'ns.A']`, longest first; never the bare root. */
function namespacePrefixes(nsPath: string): string[] {
  const out: string[] = [];
  for (let p = nsPath; p.length > NS.length; ) {
    out.push(p);
    const cut = Math.max(p.lastIndexOf('.'), p.lastIndexOf(':'));
    if (cut <= 0) break;
    p = p.slice(0, cut);
  }
  return out;
}

/**
 * The file → file edges of a set of Lua files: one for each namespace path a
 * file reads that another file defines, and one for each `require` that
 * resolves to another file.
 *
 * A namespace path resolves to the file that defines the longest matching
 * prefix of the path, so `ns.Prices.value` resolves to the file that published
 * `ns.Prices` or defined `Prices.value`. When several files define that longest
 * prefix, the path is ambiguous and gives no edge, because a missing edge is
 * safer than an invented one. Self-edges are dropped, and each pair of files
 * gives at most one edge.
 *
 * @param modules - Every Lua file's links.
 * @param projectRoot - The project root ('' when unknown), for `require` resolution.
 * @returns The edges, in module order.
 */
export function resolveLuaModuleEdges(
  modules: readonly LuaModuleLinks[],
  projectRoot: string,
): Array<{ from: string; to: string }> {
  const publishers = new Map<string, Set<string>>();
  for (const m of modules) {
    for (const p of m.publishes) {
      const files = publishers.get(p) ?? new Set<string>();
      files.add(m.file);
      publishers.set(p, files);
    }
  }
  const corpus = new Set(modules.map((m) => m.file));
  const edges: Array<{ from: string; to: string }> = [];
  for (const m of modules) {
    const targets = new Set<string>();
    for (const use of m.uses) {
      const defined = namespacePrefixes(use).map((p) => publishers.get(p)).find((files) => files !== undefined);
      if (defined?.size === 1) targets.add([...defined][0]);
    }
    for (const spec of m.requires) {
      const resolved = resolveLuaRequire(spec, m.file, corpus, projectRoot);
      if (resolved) targets.add(resolved);
    }
    targets.delete(m.file);
    for (const to of [...targets].sort()) edges.push({ from: m.file, to });
  }
  return edges;
}

/**
 * The file list of a `.toc` file, as written (`/` separators): every line that is
 * not blank, a `##` directive or a `#` comment, with trailing load conditions
 * (`[AllowLoadGameType mainline]`) dropped.
 *
 * @param text - The `.toc` file's text.
 * @returns The listed paths, relative to the `.toc` file's directory.
 */
export function parseTocFileList(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^﻿/, '').trim();
    if (!line || line.startsWith('#')) continue;
    const file = line.replace(/(\s+\[Allow[^\]]*\])+$/i, '').trim().replace(/\\/g, '/');
    if (file) out.push(file);
  }
  return out;
}

/** `<Script file="a.lua"/>` and `<Include file="b.xml"/>` in a WoW UI XML file. */
function parseXmlLoads(text: string): { scripts: string[]; includes: string[] } {
  const scripts: string[] = [];
  const includes: string[] = [];
  const re = /<(Script|Include)\b[^>]*?\bfile\s*=\s*["']([^"']+)["']/gi;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    (m[1].toLowerCase() === 'script' ? scripts : includes).push(m[2].replace(/\\/g, '/'));
  }
  return { scripts, includes };
}

function readText(file: string): string | null {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Find a listed file in the tree. The game resolves names case-insensitively, and
 * a `[Family]`/`[Game]` token in a name stands for any client flavour.
 */
function findListed(target: string, corpusFiles: ReadonlySet<string>, lowerIndex: Map<string, string[]>): string[] {
  if (/\[[A-Za-z]+\]/.test(target)) {
    const escaped = target.split(/\[[A-Za-z]+\]/).map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp(`^${escaped.join('[^/]*')}$`, 'i');
    return [...lowerIndex.values()].flat().filter((f) => re.test(f));
  }
  if (corpusFiles.has(target)) return [target];
  return lowerIndex.get(target.toLowerCase()) ?? [];
}

/**
 * The Lua files a World of Warcraft addon's `.toc` files load — directly, or
 * through the `<Script>`/`<Include>` tags of a listed `.xml` file. These are
 * entry points: the client loads them, so no `require` reaches them.
 *
 * The `.toc` files are found next to the tree's Lua files: in each directory
 * holding a `.lua` file and in its ancestors up to the project root. A tree with
 * no Lua file reads nothing.
 *
 * @param projectRoot - The project root.
 * @param corpusFiles - Every file of the tree (absolute paths).
 * @returns The absolute paths of the loaded Lua files, sorted.
 */
export function readTocLoadedFiles(projectRoot: string, corpusFiles: readonly string[]): string[] {
  return readTocLoads(projectRoot, corpusFiles).loaded;
}

/** What reading a tree's addon loader files found. */
export interface TocLoads {
  /** The Lua files the loaders list (absolute, sorted). */
  loaded: string[];
  /** The `.toc` and `.xml` loader files that were read (absolute, sorted) —
   *  consumed by the module graph, so file accounting can say so. */
  manifests: string[];
}

/**
 * {@link readTocLoadedFiles}, also naming the loader files it read.
 *
 * @param projectRoot - The project root.
 * @param corpusFiles - Every file of the tree (absolute paths).
 * @returns The loaded Lua files and the loader files read.
 */
export function readTocLoads(projectRoot: string, corpusFiles: readonly string[]): TocLoads {
  const corpus = new Set(corpusFiles);
  const luaFiles = corpusFiles.filter((f) => f.toLowerCase().endsWith('.lua'));
  if (luaFiles.length === 0) return { loaded: [], manifests: [] };
  const root = path.resolve(projectRoot);

  const dirs = new Set<string>();
  for (const f of luaFiles) {
    for (let dir = path.dirname(f); dir.startsWith(root) && !dirs.has(dir); dir = path.dirname(dir)) {
      dirs.add(dir);
      if (dir === root) break;
    }
  }
  const lowerIndex = new Map<string, string[]>();
  for (const f of luaFiles) {
    const key = f.toLowerCase();
    lowerIndex.set(key, [...(lowerIndex.get(key) ?? []), f]);
  }

  const loaded = new Set<string>();
  const manifests = new Set<string>();
  const seenXml = new Set<string>();
  const loadXml = (xmlPath: string): void => {
    const key = xmlPath.toLowerCase();
    if (seenXml.has(key)) return;
    seenXml.add(key);
    let read = xmlPath;
    let text = readText(read);
    if (text === null) text = readText((read = caseInsensitive(xmlPath)));
    if (text === null) return;
    manifests.add(read);
    const base = path.dirname(xmlPath);
    const { scripts, includes } = parseXmlLoads(text);
    for (const s of scripts) for (const f of findListed(path.join(base, s), corpus, lowerIndex)) loaded.add(f);
    for (const inc of includes) loadXml(path.join(base, inc));
  };

  for (const dir of dirs) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.toLowerCase().endsWith('.toc')) continue;
      const tocPath = path.join(dir, name);
      const text = readText(tocPath);
      if (text === null) continue;
      manifests.add(tocPath);
      for (const entry of parseTocFileList(text)) {
        const target = path.join(dir, entry);
        if (entry.toLowerCase().endsWith('.xml')) loadXml(target);
        else for (const f of findListed(target, corpus, lowerIndex)) loaded.add(f);
      }
    }
  }
  return { loaded: [...loaded].sort(), manifests: [...manifests].sort() };
}

/** The on-disk spelling of a path whose last segment differs only in case. */
function caseInsensitive(file: string): string {
  const dir = path.dirname(file);
  const want = path.basename(file).toLowerCase();
  try {
    const hit = readdirSync(dir).find((n) => n.toLowerCase() === want);
    return hit ? path.join(dir, hit) : file;
  } catch {
    return file;
  }
}
