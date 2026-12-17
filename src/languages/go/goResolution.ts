/**
 * Go receiver resolution — Spec 69 §10 S5e (#369).
 *
 * The Go half of the three-way receiver disposition. It answers the same
 * question the TypeScript processor (`analyzers/receiverRoot.ts`) answers —
 * "does this identifier resolve to a DB handle, a definitively non-DB value, or
 * something undetermined?" — using Go's own declaration grammar:
 *
 *   • `parameter_declaration`   — `db *sql.DB` (function params AND method
 *                                  receivers; both are parameter_declarations).
 *   • `var_spec`                 — package-level `var db *sql.DB`.
 *   • `short_var_declaration`    — `db, err := sql.Open(...)` / `c := New()`.
 *   • `field_declaration`        — struct field `db *sql.DB`.
 *   • `function_declaration` / `method_declaration` — the return-type half of
 *                                  form-5: `func New() *Engine` resolves a
 *                                  `router := New()` receiver to not-a-handle.
 *
 * The ecosystem list lives HERE with the Go adapter — not in a shared constant
 * and not in the TypeScript implementation's `DB_PACKAGES` (tsEcosystem.ts,
 * which is npm/TypeScript only). A
 * name is a *handle* because it resolved to the `database/sql` package (the
 * parsed SQL argument proves the handle, not the type name), never because it
 * *looks* like `db`; a name is
 * *not-a-handle* because it resolved to a local type/primitive or an ambient
 * global, never because it is on a list. A name that resolved to an
 * *unrecognized* package (a non-`database/sql` import such as `gin`, `net/http`,
 * `testing`) is `unproven` — Spec 70 R4 reports `cannot-fire` for a package the
 * manifest does not recognize, rather than guessing it is not a DB client.
 *
 * The functions here are pure and parser-agnostic at their boundary: they take
 * the already-parsed `AST` + adapter, so the analyzer layer (`receiverResolution.ts`)
 * dispatches to them the same way it dispatches to the TypeScript processor.
 */

import type { AST, LanguageAdapter, ASTNode } from '../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import type { ProvenanceEvidence } from '../../analyzers/provenance.js';
import databasePackages from './database-packages.json' with { type: 'json' };
import databaseApi from './database-api.json' with { type: 'json' };
import stdlibPackages from './stdlib-packages.json' with { type: 'json' };

/** The live tree-sitter node behind an `ASTNode` (adapter-internal only). */
type RawNode = ReturnType<typeof getRawNode>;

/**
 * Package paths whose types are DB handles. Go-only, stdlib-first.
 *
 * Spec 70 R4 / criterion 10: loaded from the per-ecosystem manifest
 * (`src/languages/go/database-packages.json`, beside the format adapter), a
 * declarative data file holding import paths only. An unlisted package reached
 * by resolution reports `cannot-fire` (see `classifyGoRootIdentifier` /
 * `classifyGoTypeText`), never a guessed `not-handle`.
 */
export const GO_DB_PACKAGES: ReadonlySet<string> = new Set(databasePackages);

/** What one DB package's API says about its values and methods. */
interface GoDbApi {
  /** The types that issue statements (`database/sql`: DB, Tx, Conn, Stmt).
   *  Every other type of the package is a value (`Rows`, `NullTime`,
   *  `DBStats`): its methods read a result or a field, never a database. */
  readonly handleTypes: ReadonlySet<string>;
  /** Handle methods whose value is another handle (`tx, err := db.BeginTx(…)`);
   *  every other method's value is a result or a plain value
   *  (`rows, err := db.QueryContext(…)`, `db.Stats()`). */
  readonly handleMethods: ReadonlySet<string>;
  /** Package functions that return a handle (`sql.Open`, `pgxpool.New`). */
  readonly handleFunctions: ReadonlySet<string>;
  /** Handle methods that send a statement or make a round trip; any other
   *  method (`db.Stats()`, `sql.OpenDB(…)`) issues none. */
  readonly statementMethods: ReadonlySet<string>;
}

/**
 * Per DB package, its API surface from the package's own declarations
 * (`database-api.json`, beside the adapter; each name is checked against
 * `go doc` where the package is installed). A package not listed here keeps
 * the package-level verdict: every value of it is a handle.
 */
const GO_DB_API: ReadonlyMap<string, GoDbApi> = new Map(
  Object.entries(databaseApi as Record<string, Record<keyof GoDbApi, string[]>>).map(([pkg, api]) => [
    pkg,
    { handleTypes: new Set(api.handleTypes), handleMethods: new Set(api.handleMethods), handleFunctions: new Set(api.handleFunctions), statementMethods: new Set(api.statementMethods) },
  ]),
);

/**
 * Does calling `method` on a value of `pkg` send a statement? True unless the
 * package's API is known and the method is not one of its statement methods.
 *
 * @param pkg The receiver's package import path, or null when unknown.
 * @param method The called method or package function.
 * @returns False only when the package API proves no statement is sent.
 */
export function goDbCallSendsStatement(pkg: string | null, method: string): boolean {
  const api = pkg ? GO_DB_API.get(pkg) : undefined;
  return !api || api.statementMethods.has(method);
}

/**
 * Go standard-library import paths — the authoritative `go list std` snapshot
 * (committed from `scripts/generate-go-stdlib.mjs`, not hand-edited). A receiver
 * whose import path resolves to a stdlib package (`fmt`, `strings`, `net/http`,
 * `reflect`, …) is `not-handle` — it cannot be a database client. This is the
 * package discriminant's `not-handle` half for Go, replacing the deleted method-
 * name surface: the *package* a receiver resolves to proves it is not a DB handle,
 * never the method name (criterion: the method name cannot discriminate).
 */
export const GO_STDLIB_PACKAGES: ReadonlySet<string> = new Set(stdlibPackages);

/** Unqualified builtin types that are definitively not a DB handle. */
const GO_NON_HANDLE_TYPES: ReadonlySet<string> = new Set([
  'bool',
  'byte',
  'complex64',
  'complex128',
  'error',
  'float32',
  'float64',
  'int',
  'int8',
  'int16',
  'int32',
  'int64',
  'rune',
  'string',
  'uint',
  'uint8',
  'uint16',
  'uint32',
  'uint64',
  'uintptr',
  'any',
  'nil',
]);

/** A receiver root's disposition (mirrors the TS processor's three-way split). */
export type GoRootDisposition = 'handle' | 'not-handle' | 'unproven';

/** How a name is bound in a Go file's scope. */
export type GoBindingKind =
  | 'import'
  | 'variable'
  | 'parameter'
  | 'field'
  | 'function'
  | 'method'
  | 'type'
  | 'const';

/**
 * A serializable projection of a Go value/initializer expression — the structure
 * `classifyGoValue` reads to resolve a variable/field initializer's disposition.
 *
 * Spec 70 Item 4 ("no AST outlives its file"): a package-scope `GoBinding` is
 * threaded *across* files via `buildGoPackageBindings`, so its `value` may not
 * hold a live tree-sitter node (which dies with the file's AST). This descriptor
 * carries only the fields `classifyGoValue` consults — the node type, its text,
 * and the `function`/`operand`/`type` named children it reads — projected
 * recursively to a bounded depth (the classifier never reads past two named-field
 * hops). It is the Go counterpart of the TypeScript `ValueDescriptor`
 * (`receiverRoot.ts`).
 */
export interface GoValueDescriptor {
  readonly type: string;
  readonly text: string;
  readonly function?: GoValueDescriptor | null;
  readonly operand?: GoValueDescriptor | null;
  readonly typeNode?: GoValueDescriptor | null;
}

/** A single Go binding: how a name is declared. */
export interface GoBinding {
  kind: GoBindingKind;
  /** Import source path (kind === 'import'). */
  source?: string;
  /** Type-annotation text (variable / parameter / field). */
  typeText?: string;
  /** Return-type text (function / method) — `(*sql.DB, error)`. */
  returnTypeText?: string;
  /** Initializer / value expression (variable / field), serializable. */
  value?: GoValueDescriptor;
  /** The start offset of the function that declares it, for a parameter or
   *  local; absent at package level. Its values resolve in that function. */
  scope?: number;
}

/**
 * Project a live tree-sitter value node onto a {@link GoValueDescriptor}. Bounded
 * to `depth` named-field hops — `classifyGoValue` reads at most `call_expression
 * → function → operand` (two hops), so depth 4 is more than sufficient while
 * guarding against pathological nesting.
 */
function describeGoValue(raw: RawNode, depth = 4): GoValueDescriptor {
  // tree-sitter-go wraps even a single `const`/`var` value in an
  // `expression_list` (`const x = `…`` → the `value` field is `expression_list`
  // whose only named child is the `raw_string_literal`). Unwrap a one-element
  // list so the descriptor carries the literal/expression itself, not the wrapper.
  if (raw.type === 'expression_list') {
    const children = raw.namedChildren ?? [];
    if (children.length === 1) return describeGoValue(children[0], depth - 1);
  }
  const child = (field: 'function' | 'operand' | 'type'): GoValueDescriptor | null => {
    if (depth <= 0) return null;
    const c = raw.childForFieldName(field);
    return c ? describeGoValue(c, depth - 1) : null;
  };
  return {
    type: raw.type,
    text: raw.text ?? '',
    function: child('function'),
    operand: child('operand'),
    typeNode: child('type'),
  };
}

/** Per-file resolution inputs the Go classifier reads. `adapter` and `sourceCode`
 *  are optional: only the extraction half (`buildGoImportMap` / `buildGoBindingEnv`)
 *  needs them — the classifier (`classifyGoRootIdentifier` / `classifyGoTypeText` /
 *  `classifyGoValue`) is a pure function of the serializable maps, so
 *  {@link classifyGoBindings} (the corpus-side, no-AST arm of
 *  `buildGoWithinFileProvenance`) builds an env without them. */
export interface GoResolutionEnv {
  provenance: ReadonlyMap<string, ProvenanceEvidence>;
  bindings: ReadonlyMap<string, GoBinding>;
  /** package-name → import path (e.g. `sql` → `database/sql`). */
  imports: ReadonlyMap<string, string>;
  adapter?: LanguageAdapter;
  sourceCode?: string;
  /** Package-scope declarations from *other* files in the same Go package. */
  packageBindings?: ReadonlyMap<string, GoBinding>;
  /** The start offset of the function a name is used in: its parameters and
   *  locals are looked up before the file's first binding of that name. */
  scope?: number;
}

/** The node types that open a Go function scope. */
const GO_SCOPE_NODES: ReadonlySet<string> = new Set(['function_declaration', 'method_declaration', 'func_literal']);

/** The key a function-local binding is stored under (`rows@1234`). */
export function goScopedKey(name: string, scope: number): string {
  return `${name}@${scope}`;
}

/**
 * The start offset of the innermost function enclosing a node — the scope its
 * names resolve in.
 *
 * @param node Any node in a Go file.
 * @param adapter The Go adapter, for parent links.
 * @returns The enclosing function's start offset, or undefined at package level.
 */
export function goEnclosingScope(node: ASTNode, adapter: LanguageAdapter): number | undefined {
  for (let cur: ASTNode | null = adapter.getParent(node); cur; cur = adapter.getParent(cur)) {
    if (GO_SCOPE_NODES.has(adapter.getNodeType(cur))) return cur.range[0];
  }
  return undefined;
}

// ── Import resolution ────────────────────────────────────────────────────────

/**
 * The package name an unaliased import binds, guessed from its path the way
 * goimports does (`ImportPathToAssumedName`, golang.org/x/tools): a trailing
 * major-version element is skipped (`github.com/jackc/pgx/v5` → `pgx`), a
 * `go-` prefix dropped (`go-redis` → `redis`), and the name cut at the first
 * non-identifier character (`gopkg.in/yaml.v3` → `yaml`).
 *
 * @param source The import path.
 * @returns The assumed package name.
 */
export function defaultPackageName(source: string): string {
  const parts = source.split('/').filter((p) => p.length > 0);
  let base = parts[parts.length - 1] ?? source;
  if (/^v\d+$/.test(base) && parts.length > 1) base = parts[parts.length - 2];
  if (base.startsWith('go-')) base = base.slice(3);
  const cut = base.search(/[^\p{L}\p{N}_]/u);
  return cut >= 0 ? base.slice(0, cut) : base;
}

/** Strip surrounding quotes from a Go string-literal node text. */
function unquote(text: string): string {
  if (text.length >= 2 && (text[0] === '"' || text[0] === '`')) {
    return text.slice(1, -1);
  }
  return text;
}

/**
 * Build the package-name → import-path map for one Go file.
 *
 * Handles both `import "database/sql"` (single) and the parenthesized
 * `import ( "database/sql"; alias "fmt" )` form — the latter is the shape
 * `adapter.extractImports` misses (its `import_declaration` iteration only
 * sees the `import_spec_list` wrapper, not the `import_spec` children). Dot and
 * blank imports (`. "x"`, `_ "x"`) are skipped: they contribute no package name.
 *
 * @param ast the parsed Go file AST
 * @param adapter the language adapter used to find `import_spec` nodes
 * @returns the package-name → import-path map for this file
 */
export function buildGoImportMap(ast: AST, adapter: LanguageAdapter): Map<string, string> {
  const imports = new Map<string, string>();
  const specs = adapter.findNodes(ast, { custom: (n: ASTNode) => n.type === 'import_spec' });
  for (const spec of specs) {
    const entry = importSpecEntry(getRawNode(spec));
    if (entry) imports.set(entry[0], entry[1]);
  }
  return imports;
}

/**
 * One `import_spec` as `[package name, import path]`.
 *
 * @param raw An `import_spec` node.
 * @returns The pair, or null for a dot/blank import or a spec with no path.
 */
function importSpecEntry(raw: RawNode): [string, string] | null {
  const pathNode = raw.childForFieldName('path');
  const source = pathNode ? unquote(pathNode.text) : null;
  if (!source) return null;
  const nameNode = raw.childForFieldName('name');
  if (!nameNode) return [defaultPackageName(source), source];
  if (nameNode.type === 'package_identifier' || nameNode.type === 'identifier') return [nameNode.text, source];
  return null; // dot or blank import — no package name to resolve
}

/**
 * A file's imports read from its top-level declarations, for the extractors
 * that hold only the tree (no adapter).
 *
 * @param root The file's root node.
 * @returns Package name → import path.
 */
export function rawImportMap(root: RawNode): Map<string, string> {
  const imports = new Map<string, string>();
  for (const decl of root.namedChildren) {
    if (decl.type !== 'import_declaration') continue;
    for (const child of decl.namedChildren) {
      const specs = child.type === 'import_spec_list' ? child.namedChildren : [child];
      for (const spec of specs) {
        const entry = spec.type === 'import_spec' ? importSpecEntry(spec) : null;
        if (entry) imports.set(entry[0], entry[1]);
      }
    }
  }
  return imports;
}

// ── Binding extraction ───────────────────────────────────────────────────────

/**
 * Build the per-file binding environment: imports, parameters (incl. method
 * receivers), package/local vars, short-vars, struct fields, function/method
 * return types, and local type declarations.
 *
 * @param ast the parsed Go file AST
 * @param adapter the language adapter used to walk nodes
 * @param sourceCode the file source text for reading node text
 * @returns the name → binding map for every name bound in the file
 */
export function buildGoBindingEnv(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
): Map<string, GoBinding> {
  const bindings = new Map<string, GoBinding>();
  const imports = buildGoImportMap(ast, adapter);
  for (const [pkgName, source] of imports) {
    if (!bindings.has(pkgName)) bindings.set(pkgName, { kind: 'import', source });
  }

  // A function's parameters and locals are keyed by the function too, so two
  // functions binding the same name (`rows`) each resolve their own; the plain
  // name keeps the file's first binding for a use with no scope of its own.
  const bindLocal = (name: string, binding: GoBinding, scope: number | undefined): void => {
    if (scope !== undefined) {
      const key = goScopedKey(name, scope);
      if (!bindings.has(key)) bindings.set(key, { ...binding, scope });
    }
    if (!bindings.has(name)) bindings.set(name, binding);
  };
  const rawWalk = (node: ASTNode, scope: number | undefined, visit: (raw: RawNode, scope: number | undefined) => void): void => {
    const raw = getRawNode(node);
    const inner = GO_SCOPE_NODES.has(raw.type) ? raw.startIndex : scope;
    visit(raw, inner);
    for (const child of adapter.getChildren(node)) rawWalk(child, inner, visit);
  };

  rawWalk(ast.root, undefined, (raw, scope) => {
    switch (raw.type) {
      case 'parameter_declaration': {
        const nameNode = raw.childForFieldName('name');
        const typeNode = raw.childForFieldName('type');
        if (nameNode) bindLocal(nameNode.text, { kind: 'parameter', typeText: typeNode?.text }, scope);
        break;
      }
      case 'var_spec': {
        const nameNode = raw.childForFieldName('name');
        const typeNode = raw.childForFieldName('type');
        const valueNode = raw.childForFieldName('value');
        if (nameNode) {
          bindLocal(nameNode.text, {
            kind: 'variable',
            typeText: typeNode?.text,
            value: valueNode ? describeGoValue(valueNode) : undefined,
          }, scope);
        }
        break;
      }
      case 'short_var_declaration': {
        const left = raw.childForFieldName('left');
        const right = raw.childForFieldName('right');
        const rightExprs = right?.namedChildren ?? [];
        const singleRight = rightExprs.length === 1 ? rightExprs[0] : null;
        for (const id of left?.namedChildren ?? []) {
          if (id.type !== 'identifier') continue;
          bindLocal(id.text, { kind: 'variable', value: singleRight ? describeGoValue(singleRight) : undefined }, scope);
        }
        break;
      }
      case 'field_declaration': {
        const nameNode = raw.childForFieldName('name');
        const typeNode = raw.childForFieldName('type');
        const valueNode = raw.childForFieldName('value');
        if (nameNode && !bindings.has(nameNode.text)) {
          bindings.set(nameNode.text, {
            kind: 'field',
            typeText: typeNode?.text,
            value: valueNode ? describeGoValue(valueNode) : undefined,
          });
        }
        break;
      }
      case 'type_spec': {
        const nameNode = raw.childForFieldName('name');
        if (nameNode && !bindings.has(nameNode.text)) {
          bindings.set(nameNode.text, { kind: 'type' });
        }
        for (const [key, binding] of structFieldBindings(raw, imports)) if (!bindings.has(key)) bindings.set(key, binding);
        break;
      }
      case 'const_spec': {
        // A package-level `const` — the sqlc-generated SQL surface: sqlc emits
        // `const getAllUsers = `-- name: GetAllUsers :many\nSELECT …`` and the
        // query method references it by identifier
        // (`q.db.QueryContext(ctx, getAllUsers)`). The value is a literal; store
        // it as a serializable descriptor so the analyzer can unquote it with
        // `stripSqlQuotes` (raw strings are literal, interpreted strings un-escape).
        const nameNode = raw.childForFieldName('name');
        const valueNode = raw.childForFieldName('value');
        if (nameNode) bindLocal(nameNode.text, { kind: 'const', value: valueNode ? describeGoValue(valueNode) : undefined }, scope);
        break;
      }
      case 'function_declaration':
      case 'method_declaration': {
        const nameNode = raw.childForFieldName('name');
        const resultNode = raw.childForFieldName('result');
        if (nameNode && !bindings.has(nameNode.text)) {
          bindings.set(nameNode.text, {
            kind: raw.type === 'method_declaration' ? 'method' : 'function',
            returnTypeText: resultNode?.text,
          });
        }
        break;
      }
    }
  });

  return bindings;
}

/**
 * Build a *package-scope* symbol table from a set of Go files in the same
 * package: top-level `function_declaration`/`method_declaration` (name + return
 * type), `type_declaration` → `type_spec` (name), and `var_declaration` →
 * `var_spec` (name + type + value). Local declarations (params, short-vars,
 * fields inside function bodies) are deliberately excluded — those are file/scope
 * local and must never bleed across files.
 *
 * This is the Go equivalent of the TS cross-file in-repo resolution: an
 * unqualified package-level call like `New()` / `CreateTestContext()` in one
 * file resolves through the symbol declared in a *sibling* file, so its return
 * type (`*Engine` / `*Context`) drives the receiver disposition instead of
 * `unproven`.
 *
 * @param files the Go files (AST + adapter) that share this package
 * @returns the package-scope name → binding symbol table
 */
export function buildGoPackageBindings(
  files: readonly { ast: AST; adapter: LanguageAdapter }[],
): Map<string, GoBinding> {
  const bindings = new Map<string, GoBinding>();
  for (const { ast } of files) {
    for (const [name, binding] of buildGoFileBindings(ast)) {
      if (!bindings.has(name)) bindings.set(name, binding);
    }
  }
  return bindings;
}

/**
 * The named fields of a struct type declaration, keyed `Type.field` so a
 * selector chain (`r.db` with `r *Repo`) can find the field's declared type.
 * Embedded fields carry no name and are skipped.
 *
 * @param typeSpec A `type_spec` node.
 * @param imports The declaring file's imports, to record a field's package.
 * @returns `[Type.field, field binding]` pairs; empty for a non-struct type.
 */
function structFieldBindings(typeSpec: RawNode, imports: ReadonlyMap<string, string>): Array<[string, GoBinding]> {
  const typeName = typeSpec.childForFieldName('name')?.text;
  const struct = typeSpec.childForFieldName('type');
  if (!typeName || struct?.type !== 'struct_type') return [];
  const out: Array<[string, GoBinding]> = [];
  const list = struct.namedChildren.find((c) => c.type === 'field_declaration_list');
  for (const field of list?.namedChildren ?? []) {
    if (field.type !== 'field_declaration') continue;
    const typeText = field.childForFieldName('type')?.text;
    // A sibling file may import the package under another name, or not at all,
    // so the field carries its qualifier's import path from the declaring file.
    const qualifier = typeText?.replace(/^[*\[\]\d\s]*/, '').match(/^([A-Za-z_]\w*)\./)?.[1];
    const source = qualifier ? imports.get(qualifier) : undefined;
    for (const name of field.namedChildren.filter((c) => c.type === 'field_identifier')) {
      out.push([`${typeName}.${name.text}`, source ? { kind: 'field', typeText, source } : { kind: 'field', typeText }]);
    }
  }
  return out;
}

/**
 * Extract one Go file's *package-scope* declarations — the per-file half of
 * {@link buildGoPackageBindings}. Spec 70 Item 4 (2a): the phase model lifts
 * this per-file extraction into the `go-package-bindings` file fact so the
 * cross-file fixed point can group files by directory and merge first-wins,
 * exactly as {@link buildGoPackageBindings} does, with no AST outliving its
 * file. The bindings returned are `GoBinding` (already a serializable
 * projection: `value` is a {@link GoValueDescriptor}, not a live node).
 *
 * @param ast the parsed Go file AST
 * @returns this file's package-scope name → binding symbol table
 */
export function buildGoFileBindings(ast: AST): Map<string, GoBinding> {
  const bindings = new Map<string, GoBinding>();
  const root = getRawNode(ast.root);
  const imports = rawImportMap(root);
  for (const decl of root.namedChildren) {
    switch (decl.type) {
      case 'function_declaration':
      case 'method_declaration': {
        const nameNode = decl.childForFieldName('name');
        const resultNode = decl.childForFieldName('result');
        if (nameNode && !bindings.has(nameNode.text)) {
          bindings.set(nameNode.text, {
            kind: decl.type === 'method_declaration' ? 'method' : 'function',
            returnTypeText: resultNode?.text,
          });
        }
        break;
      }
      case 'type_declaration': {
        for (const spec of decl.namedChildren) {
          if (spec.type !== 'type_spec') continue;
          const nameNode = spec.childForFieldName('name');
          if (nameNode && !bindings.has(nameNode.text)) {
            bindings.set(nameNode.text, { kind: 'type' });
          }
          for (const [key, binding] of structFieldBindings(spec, imports)) if (!bindings.has(key)) bindings.set(key, binding);
        }
        break;
      }
      case 'const_declaration': {
        // A package-level `const` in a sibling file: in Go it can only hold a
        // compile-time constant, so a SQL argument built from it is value-free.
        for (const spec of decl.namedChildren) {
          if (spec.type !== 'const_spec') continue;
          for (const nameNode of spec.namedChildren.filter((c) => c.type === 'identifier')) {
            if (!bindings.has(nameNode.text)) bindings.set(nameNode.text, { kind: 'const' });
          }
        }
        break;
      }
      case 'var_declaration': {
        for (const spec of decl.namedChildren) {
          if (spec.type !== 'var_spec') continue;
          const nameNode = spec.childForFieldName('name');
          const typeNode = spec.childForFieldName('type');
          const valueNode = spec.childForFieldName('value');
          if (nameNode && !bindings.has(nameNode.text)) {
            bindings.set(nameNode.text, {
              kind: 'variable',
              typeText: typeNode?.text,
              value: valueNode ? describeGoValue(valueNode) : undefined,
            });
          }
        }
        break;
      }
    }
  }
  return bindings;
}

// ── Classification ───────────────────────────────────────────────────────────

/** Resolve a package name to its import path (or null when not imported). */
function resolvePackage(pkgName: string, env: GoResolutionEnv): string | null {
  return env.imports.get(pkgName) ?? null;
}

/**
 * The first return *type* of a Go function signature text, e.g.
 * `(*sql.DB, error)` → `*sql.DB`, `*Engine` → `*Engine`,
 * `(c *Context, r *Engine)` → `*Context` (named results). Handles three shapes:
 *
 *   1. bare      — `*Engine`, `error`, `map[string]*sql.DB`
 *   2. parens    — `(*sql.DB, error)` → strip the outer parens, take first
 *   3. named     — `(c *Context, r *Engine)` → drop the leading result *name*,
 *                  keep its type
 *
 * Splits on top-level commas (tracking paren/bracket/brace depth) so
 * `map[string]*sql.DB` and `func() error` stay whole.
 */
function firstReturnType(resultText: string): string {
  let t = resultText.trim();
  // Strip a single outer paren group: `(c *Context, r *Engine)` →
  // `c *Context, r *Engine`, `(*sql.DB, error)` → `*sql.DB, error`.
  if (t.startsWith('(') && t.endsWith(')')) t = t.slice(1, -1).trim();

  let depth = 0;
  let first = '';
  for (const ch of t) {
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (ch === ',' && depth === 0) break;
    first += ch;
  }
  first = first.trim();

  // Named result: `c *Context` → the name is a plain identifier prefix, the type
  // is the rest. A bare type like `*Context` / `map[K]V` / `chan int` has no
  // such leading identifier, and `map`/`chan`/`func`/`struct`/`interface` are
  // type keywords, never result names.
  const named = first.match(/^([A-Za-z_][A-Za-z0-9_]*)\s+(.+)$/s);
  if (named && !/^(map|chan|func|struct|interface)$/.test(named[1])) {
    return named[2].trim();
  }
  return first;
}

/**
 * Is this root identifier an import of a standard-library package that is not
 * a database client (`log`, `fmt`, `strings`)? Such a call runs no SQL whatever
 * its argument says: `log.Printf("DELETE … " + id)` logs SQL-shaped text.
 *
 * @param name The bare root identifier.
 * @param env The file's Go resolution environment.
 * @returns True only for a non-DB standard-library package import.
 */
export function isGoNonDbStdlibRoot(name: string, env: GoResolutionEnv): boolean {
  const binding = goLookup(name, env);
  if (binding?.kind !== 'import') return false;
  const source = binding.source ?? '';
  return GO_STDLIB_PACKAGES.has(source) && !GO_DB_PACKAGES.has(source);
}

/**
 * A package's disposition: a DB package proves handle, a stdlib package
 * not-handle (it cannot be a DB client), and any other package is unrecognized
 * or an unlisted client — `unproven` (cannot-fire), never a guessed
 * `not-handle` (Spec 70 R4).
 *
 * @param source The import path.
 * @param typeName The type within it, when a value's type is known: only a
 *   DB package's handle types are handles.
 * @returns The disposition its values carry.
 */
function classifyGoPackage(source: string, typeName?: string): GoRootDisposition {
  const api = GO_DB_API.get(source);
  if (api && typeName !== undefined && !api.handleTypes.has(typeName)) return 'not-handle';
  if (GO_DB_PACKAGES.has(source)) return 'handle';
  return GO_STDLIB_PACKAGES.has(source) ? 'not-handle' : 'unproven';
}

/**
 * Follow struct fields from a type: `Repo` then `.db` gives the declared type
 * of `Repo.db` and, when the declaring file imported its package, that path.
 *
 * @param typeText The starting type (`*Repo`).
 * @param members The field names to follow.
 * @param env The resolution environment (file + package bindings).
 * @returns The last field's type and package, or `unseen` when a hop's struct
 *   or field is not declared anywhere visible.
 */
function walkGoFields(
  typeText: string,
  members: readonly string[],
  env: GoResolutionEnv,
): { typeText: string; source?: string } | 'unseen' {
  let current: { typeText: string; source?: string } = { typeText };
  for (const member of members) {
    const typeName = localTypeName(current.typeText);
    const field = typeName ? goLookup(`${typeName}.${member}`, env) : undefined;
    if (field?.kind !== 'field' || !field.typeText) return 'unseen';
    current = { typeText: field.typeText, source: field.source };
  }
  return current;
}

/** Is a name provenanced as a DB handle where it is used? A function-local
 *  binding answers for itself; otherwise the file's (or package's) name does. */
function goProvenanced(name: string, env: GoResolutionEnv): boolean {
  if (env.scope !== undefined) {
    const key = goScopedKey(name, env.scope);
    if (env.bindings.has(key)) return env.provenance.has(key);
  }
  return env.provenance.has(name);
}

/** A name's binding in the file, else in a sibling file of its package. */
/**
 * Whether a Go root name is bound to an import (`strings`, `sql`), so its
 * disposition is the package's word rather than an inference from a local type.
 *
 * @param name - The bare root identifier.
 * @param env - The file's Go resolution environment.
 * @returns true when the name resolves to an import binding.
 */
export function goRootIsImport(name: string, env: GoResolutionEnv): boolean {
  return goLookup(name, env)?.kind === 'import';
}

function goLookup(key: string, env: GoResolutionEnv): GoBinding | undefined {
  const scoped = env.scope !== undefined ? env.bindings.get(goScopedKey(key, env.scope)) : undefined;
  return scoped ?? env.bindings.get(key) ?? env.packageBindings?.get(key);
}

/** A typed value binding's declared type (parameter, variable or field). */
function declaredTypeOf(binding: GoBinding | undefined): string | undefined {
  const typed = binding && (binding.kind === 'parameter' || binding.kind === 'variable' || binding.kind === 'field');
  return typed ? binding.typeText : undefined;
}

/**
 * Classify a selector chain through declared struct field types: `r.db` with
 * `r *Repo` and `type Repo struct { db *sql.DB }` is a handle by declaration,
 * whatever SQL the call carries. A field's package comes from the file that
 * declares it.
 *
 * @param root The chain's base identifier (`r`).
 * @param members The field names after it (`['db']`), the method excluded.
 * @param env The resolution environment (file + package bindings).
 * @returns null when the root is not a typed value of a local named type (the
 *   chain says nothing); `unproven` when a hop's struct is not visible here;
 *   else the last field's disposition.
 */
export function classifyGoSelector(root: string, members: readonly string[], env: GoResolutionEnv): GoRootDisposition | null {
  const rootType = declaredTypeOf(goLookup(root, env));
  if (members.length === 0 || !rootType || !localTypeName(rootType)) return null;
  const last = walkGoFields(rootType, members, env);
  if (last === 'unseen') return 'unproven';
  return last.source
    ? classifyGoPackage(last.source, qualifiedTypeName(last.typeText))
    : classifyGoTypeText(last.typeText, env, 0);
}

/**
 * The package a receiver chain's value belongs to: `db` declared `*sql.DB`,
 * `r.db` through Repo's field, `db` assigned from `sql.Open(…)`, or a package
 * name itself (`sql` in `sql.OpenDB(…)`).
 *
 * @param root The chain's base identifier.
 * @param members The field names after it, the method excluded.
 * @param env The resolution environment (file + package bindings).
 * @param depth The recursion guard, for values assigned from other values.
 * @returns The import path, or null when the chain's package cannot be read.
 */
export function goReceiverPackage(root: string, members: readonly string[], env: GoResolutionEnv, depth = 0): string | null {
  const binding = goLookup(root, env);
  if (binding?.kind === 'import') return members.length === 0 ? binding.source ?? null : null;
  const rootType = declaredTypeOf(binding);
  if (!rootType) return members.length === 0 && depth < 8 ? callValuePackage(binding, env, depth) : null;
  const last = walkGoFields(rootType, members, env);
  if (last === 'unseen') return null;
  return last.source ?? typePackage(last.typeText, env);
}

/**
 * The package of a value assigned from a call: a package function's
 * (`db := sql.Open(…)`), or the receiver's for a method (`tx := r.db.BeginTx(…)`
 * is database/sql's, as `r.db` is).
 */
function callValuePackage(binding: GoBinding | undefined, env: GoResolutionEnv, depth: number): string | null {
  const fn = binding?.kind === 'variable' && binding.value?.type === 'call_expression' ? binding.value.function : null;
  const receiver = fn?.type === 'selector_expression' ? fn.operand?.text : undefined;
  if (!receiver) return null;
  // The value resolves where the binding was declared.
  const at = binding?.scope !== undefined ? { ...env, scope: binding.scope } : env;
  const [root, ...members] = receiver.split('.');
  return goReceiverPackage(root, members, at, depth + 1);
}

/** The import path of a qualified type text's package (`*sql.DB` → `database/sql`). */
function typePackage(typeText: string, env: GoResolutionEnv): string | null {
  const qualifier = typeText.replace(/^[*\[\]\d\s]*/, '').match(/^([A-Za-z_]\w*)\./)?.[1];
  return qualifier ? resolvePackage(qualifier, env) : null;
}

/**
 * The disposition of a call's value on a receiver chain (`r.db.BeginTx(…)`,
 * `db.QueryContext(…)`, `sql.Open(…)`). A known package's API decides: a
 * handle method's or constructor's value is a handle, any other call's is not. For an unlisted package, a value
 * derived from a handle stays a handle.
 *
 * @param receiver The call's receiver text (`r.db`, `db`).
 * @param method The called method.
 * @param env The resolution environment.
 * @param depth The recursion guard.
 * @returns The value's disposition, or null when the receiver is not a proven handle.
 */
function callValueDisposition(receiver: string, method: string, env: GoResolutionEnv, depth: number): GoRootDisposition | null {
  const [root, ...members] = receiver.split('.');
  const chain = members.length > 0 ? classifyGoSelector(root, members, env) : null;
  const receiverIs = chain ?? (goProvenanced(root, env) ? 'handle' : classifyGoRootIdentifier(root, env, depth + 1));
  if (receiverIs !== 'handle') return null;
  const api = GO_DB_API.get(goReceiverPackage(root, members, env) ?? '');
  if (!api) return 'handle';
  // On a package name the call is a package function (`sql.Open`).
  const packageFunction = members.length === 0 && goLookup(root, env)?.kind === 'import';
  return (packageFunction ? api.handleFunctions : api.handleMethods).has(method) ? 'handle' : 'not-handle';
}

/**
 * Is the value a call returns a database handle? `db.BeginTx(…)` gives one;
 * `db.QueryRowContext(…)` gives a row, so `.Scan(…)` on it is a call on the
 * row, not on `db`.
 *
 * @param receiver The call's receiver text (`r.db`, `db`).
 * @param method The called method.
 * @param env The resolution environment.
 * @returns `handle` or `not-handle`, or null when the receiver is not a proven handle.
 */
export function goCallValue(receiver: string, method: string, env: GoResolutionEnv): GoRootDisposition | null {
  return callValueDisposition(receiver, method, env, 0);
}

/** The type name of a qualified type text (`*sql.Rows` → `Rows`), or undefined. */
function qualifiedTypeName(typeText: string): string | undefined {
  return typeText.replace(/^[*\[\]\d\s]*/, '').match(/^[A-Za-z_]\w*\.([A-Za-z_]\w*)$/)?.[1];
}

/** The local named type a type text refers to (`*Repo` → `Repo`), or null for
 *  a qualified, composite or builtin type. */
function localTypeName(typeText: string | undefined): string | null {
  const name = typeText?.replace(/^\*/, '').trim();
  return name && /^[A-Za-z_]\w*$/.test(name) && !GO_NON_HANDLE_TYPES.has(name) ? name : null;
}

/**
 * Classify a bare Go root identifier's disposition under the file's env.
 *
 * @param name the bare root identifier to classify
 * @param env the file's Go resolution environment (provenance, bindings, imports)
 * @param depth recursion guard; classification gives up past depth 8
 * @returns `handle`, `not-handle`, or `unproven`
 */
export function classifyGoRootIdentifier(
  name: string,
  env: GoResolutionEnv,
  depth = 0,
): GoRootDisposition {
  if (!name) return 'unproven';
  if (goProvenanced(name, env)) return 'handle';
  if (depth > 8) return 'unproven';

  const binding = goLookup(name, env);
  if (!binding) return 'not-handle'; // ambient global → not-handle

  switch (binding.kind) {
    case 'import':
      return classifyGoPackage(binding.source ?? '');
    case 'variable':
    case 'field':
      if (binding.typeText) return classifyGoTypeText(binding.typeText, env, depth);
      if (binding.value) return classifyGoValue(binding.value, env, depth);
      return 'unproven';
    case 'parameter':
      if (binding.typeText) return classifyGoTypeText(binding.typeText, env, depth);
      return 'unproven';
    case 'function':
    case 'method':
      if (binding.returnTypeText) {
        return classifyGoTypeText(firstReturnType(binding.returnTypeText), env, depth + 1);
      }
      return 'unproven';
    case 'type':
      // A local type name is definitively not a DB handle (unless provenanced,
      // checked above).
      return 'not-handle';
    case 'const':
      // A `const` can only hold a compile-time literal (string/number/bool),
      // never a DB handle, so it is definitively not a handle (unless provenanced,
      // checked above). The sqlc SQL const reaches the parser via the SQL-argument
      // source's `extractStaticSql` const resolution, not via this classifier.
      return 'not-handle';
  }
}

/**
 * Classify a Go type text (`*sql.DB`, `sql.DB`, `*gin.Context`, `string`).
 * Strips pointer/slice prefixes, then dispatches on qualified (`pkg.Type`) vs
 * unqualified (`Type` / builtin).
 *
 * @param typeText the Go type expression to classify
 * @param env the file's Go resolution environment
 * @param depth recursion guard
 * @returns `handle`, `not-handle`, or `unproven`
 */
export function classifyGoTypeText(
  typeText: string,
  env: GoResolutionEnv,
  depth: number,
): GoRootDisposition {
  let t = typeText.trim();
  // Strip leading pointer (`*sql.DB`) and slice/array (`[]byte`, `[4]string`)
  // prefixes. The slice regex is anchored to a leading `[`, so a `map[K]V` type
  // (no leading `[`) is left untouched.
  for (;;) {
    if (t.startsWith('*')) {
      t = t.slice(1).trim();
      continue;
    }
    const slice = t.match(/^\[(\d*)\](.*)$/s);
    if (slice) {
      t = slice[2].trim();
      continue;
    }
    break;
  }

  const dot = t.indexOf('.');
  if (dot > 0 && !/[\s()\[\]{},*]/.test(t)) {
    // Qualified type: `pkg.Type`. Handle-ness follows the *package* (the
    // `database/sql` import path), never the type name — the parsed SQL argument
    // is the handle proof; the package is the resolution fallback.
    const source = resolvePackage(t.slice(0, dot), env);
    return source === null ? 'unproven' : classifyGoPackage(source, t.slice(dot + 1)); // not imported → unknown
  }

  // Unqualified: a builtin or a local named type.
  if (GO_NON_HANDLE_TYPES.has(t)) return 'not-handle';
  return classifyGoRootIdentifier(t, env, depth + 1);
}

/**
 * Classify a Go value expression's disposition (an initializer). A call to a
 * function whose return type is known resolves through it — `c := New()` where
 * `New() *Engine` is not-a-handle, `db := sql.Open(...)` is a handle.
 */
function classifyGoValue(
  raw: GoValueDescriptor,
  env: GoResolutionEnv,
  depth: number,
): GoRootDisposition {
  if (raw.type === 'identifier') {
    return classifyGoRootIdentifier(raw.text, env, depth + 1);
  }

  if (raw.type === 'call_expression') {
    const fnNode = raw.function;
    if (fnNode?.type === 'identifier') {
      const name = fnNode.text;
      if (goProvenanced(name, env)) return 'handle';
      const b = goLookup(name, env);
      if (b && (b.kind === 'function' || b.kind === 'method') && b.returnTypeText) {
        return classifyGoTypeText(firstReturnType(b.returnTypeText), env, depth + 1);
      }
      return 'unproven';
    }
    if (fnNode?.type === 'selector_expression') {
      const operand = fnNode.operand;
      const root = operand?.text ?? '';
      const method = fnNode.text.slice(root.length + 1);
      // `tx, err := r.db.BeginTx(…)` is a handle; `rows, err := db.QueryContext(…)`
      // is the query's result.
      const value = root ? callValueDisposition(root, method, env, depth) : null;
      if (value) return value;
      if (root && goProvenanced(root, env)) return 'handle';
      const b = goLookup(root, env);
      if (b && b.kind === 'import') {
        const source = b.source ?? '';
        if (GO_DB_PACKAGES.has(source)) return 'handle';
        if (GO_STDLIB_PACKAGES.has(source)) return 'not-handle';
        return 'unproven';
      }
      return 'unproven';
    }
    return 'unproven';
  }

  if (raw.type === 'selector_expression') {
    const operand = raw.operand;
    if (operand?.type === 'identifier') return classifyGoRootIdentifier(operand.text, env, depth + 1);
    return 'unproven';
  }

  if (raw.type === 'unary_expression') {
    // `&Context{}` / `&sql.DB{}` — classify the operand (the address-of target).
    const operand = raw.operand;
    if (operand) {
      const opText = operand.text;
      if (opText) return classifyGoTypeText(opText, env, depth + 1);
    }
    return 'unproven';
  }

  if (raw.type === 'composite_literal') {
    const typeNode = raw.typeNode;
    if (typeNode?.text) return classifyGoTypeText(typeNode.text, env, depth + 1);
    return 'unproven';
  }

  if (
    raw.type === 'interpreted_string_literal' ||
    raw.type === 'raw_string_literal' ||
    raw.type === 'int_literal' ||
    raw.type === 'float_literal' ||
    raw.type === 'true' ||
    raw.type === 'false' ||
    raw.type === 'nil'
  ) {
    return 'not-handle';
  }

  return 'unproven';
}

// ── Unproven reason (Go) ─────────────────────────────────────────────────────

/** The package path a qualified type text (`*ent.Client`, `sqlx.DB`) resolves to,
 *  when that package is imported but absent from the database-packages manifest.
 *  Mirrors `classifyGoTypeText`'s pointer/slice stripping + qualified-type
 *  package resolution, but returns the *source* instead of the disposition. */
function unrecognizedPackageInType(typeText: string, env: GoResolutionEnv): string | null {
  let t = typeText.trim();
  for (;;) {
    if (t.startsWith('*')) {
      t = t.slice(1).trim();
      continue;
    }
    const slice = t.match(/^\[(\d*)\](.*)$/s);
    if (slice) {
      t = slice[2].trim();
      continue;
    }
    break;
  }
  const dot = t.indexOf('.');
  if (dot > 0 && !/[\s()\[\]{},*]/.test(t)) {
    const pkgName = t.slice(0, dot);
    const source = resolvePackage(pkgName, env);
    if (source !== null && !GO_DB_PACKAGES.has(source)) return source;
  }
  return null;
}

/** The package path a value/initializer descriptor resolves to when that package
 *  is imported but absent from the manifest (`client, _ := ent.Open(…)` → `ent` →
 *  `entgo.io/ent`). Mirrors `classifyGoValue`'s selector/identifier/type arms. */
function unrecognizedPackageInValue(
  raw: GoValueDescriptor,
  env: GoResolutionEnv,
  depth: number,
): string | null {
  if (depth > 8) return null;
  if (raw.type === 'selector_expression') {
    if (raw.operand?.type === 'identifier') {
      const b = goLookup(raw.operand.text, env);
      if (b?.kind === 'import') return b.source && !GO_DB_PACKAGES.has(b.source) ? b.source : null;
    }
    return null;
  }
  if (raw.type === 'call_expression') {
    const fn = raw.function;
    if (!fn) return null;
    if (fn.type === 'identifier') {
      const b = goLookup(fn.text, env);
      if (b && (b.kind === 'function' || b.kind === 'method') && b.returnTypeText) {
        return unrecognizedPackageInType(firstReturnType(b.returnTypeText), env);
      }
      return null;
    }
    return unrecognizedPackageInValue(fn, env, depth + 1);
  }
  if (raw.type === 'unary_expression' || raw.type === 'composite_literal') {
    if (raw.typeNode?.text) return unrecognizedPackageInType(raw.typeNode.text, env);
    return null;
  }
  return null;
}

/** The package path a binding resolves to when it is imported but absent from the
 *  manifest — the source `describeGoUnprovenCause` names instead of a generic
 *  "indeterminate". Returns null when the binding does not resolve to an
 *  unrecognized package (no type, an unlisted-but-unimported name, etc.). */
function unrecognizedPackageOf(binding: GoBinding, env: GoResolutionEnv, depth = 0): string | null {
  if (depth > 8) return null;
  switch (binding.kind) {
    case 'import':
      return binding.source && !GO_DB_PACKAGES.has(binding.source) ? binding.source : null;
    case 'parameter':
    case 'variable':
    case 'field':
      if (binding.typeText) return unrecognizedPackageInType(binding.typeText, env);
      if (binding.value) return unrecognizedPackageInValue(binding.value, env, depth + 1);
      return null;
    case 'function':
    case 'method':
      if (binding.returnTypeText) {
        return unrecognizedPackageInType(firstReturnType(binding.returnTypeText), env);
      }
      return null;
    default:
      return null;
  }
}

/**
 * Why a Go root classified `unproven` stayed unresolved — the Go-specific reason
 * behind `goResolution.resolveRoot`. Where the generic `describeUnprovenCause`
 * reports a qualified type as "indeterminate", this names the package the type
 * *does* resolve to when that package is absent from the database-packages
 * manifest: `*ent.Client` is not indeterminate — it resolves to `entgo.io/ent`,
 * which the manifest simply does not list (Spec 70 R4 — an unrecognized package
 * reached by resolution is an honest unknown, not a guessed clean).
 *
 * @param root the receiver's base identifier being described.
 * @param env the file's Go resolution environment (provenance, bindings, imports).
 * @returns a human-readable reason the root stayed `unproven`.
 */
export function describeGoUnprovenCause(root: string, env: GoResolutionEnv): string {
  if (goProvenanced(root, env)) return 'resolved to a DB handle (misclassified)';
  const binding = goLookup(root, env);
  if (!binding) return 'has no binding in the file scope chain';

  const pkg = unrecognizedPackageOf(binding, env);
  if (pkg) {
    return `resolves to \`${pkg}\` — an unrecognized package (not in the database-packages manifest)`;
  }

  switch (binding.kind) {
    case 'import':
      return `imports from '${binding.source ?? '?'}' — an unrecognized package (not in the database-packages manifest)`;
    case 'parameter':
      return binding.typeText ? `parameter type \`${binding.typeText}\` is indeterminate` : 'is an un-annotated parameter';
    case 'variable':
      if (binding.typeText) return `declared type \`${binding.typeText}\` is indeterminate`;
      return binding.value ? 'is an un-annotated factory return' : 'is an un-annotated declaration';
    case 'field':
      if (binding.typeText) return `field type \`${binding.typeText}\` is indeterminate`;
      return binding.value ? 'is an un-annotated field initializer' : 'is an un-annotated struct field';
    case 'function':
    case 'method':
      return 'is a function reference without a DB return type';
    case 'type':
      return 'is a local type name';
    default:
      return 'is indeterminate';
  }
}

// ── Within-file provenance ───────────────────────────────────────────────────

/**
 * The Go within-file provenance: seed DB package names (`sql` for
 * `database/sql`) plus every binding whose type/value resolves to a DB handle.
 * `packageBindings` (optional) carries package-scope declarations from *other*
 * files in the same package, so `router := New()` resolves `New`'s return type
 * (`*Engine` → not-a-handle) instead of falling back to `unproven`.
 *
 * @param ast the parsed Go file AST
 * @param adapter the language adapter used to walk nodes
 * @param sourceCode the file source text for reading node text
 * @param packageBindings package-scope declarations from sibling files (optional)
 * @returns the name → provenance-evidence map of DB handles resolved in this file
 */
export function buildGoWithinFileProvenance(
  ast: AST,
  adapter: LanguageAdapter,
  sourceCode: string,
  packageBindings?: ReadonlyMap<string, GoBinding>,
): Map<string, ProvenanceEvidence> {
  const imports = buildGoImportMap(ast, adapter);
  const bindings = buildGoBindingEnv(ast, adapter, sourceCode);
  return classifyGoBindings(imports, bindings, packageBindings);
}

/**
 * The corpus-side, no-AST arm of {@link buildGoWithinFileProvenance}: seed DB
 * package names then classify every binding against the (already-extracted)
 * imports + bindings + package-scope declarations. This is the functional
 * half — it reads only the serializable maps, so the receiver-provenance corpus
 * producer (Spec 70 Item 4) can finalize a Go file's within-file provenance once
 * its sibling package-scope symbols are known, without re-holding the AST.
 *
 * @param imports package-name → import path for the file
 * @param bindings the file's name → binding environment (from `buildGoBindingEnv`)
 * @param packageBindings package-scope declarations from sibling `.go` files
 * @returns the name → provenance-evidence map of DB handles resolved in this file
 */
export function classifyGoBindings(
  imports: ReadonlyMap<string, string>,
  bindings: ReadonlyMap<string, GoBinding>,
  packageBindings?: ReadonlyMap<string, GoBinding>,
): Map<string, ProvenanceEvidence> {
  const env: GoResolutionEnv = {
    provenance: new Map(),
    bindings,
    imports,
    packageBindings,
  };

  const prov = new Map<string, ProvenanceEvidence>();

  for (const [pkgName, source] of imports) {
    if (GO_DB_PACKAGES.has(source)) {
      prov.set(pkgName, {
        identifier: pkgName,
        reason: 'package',
        source: `import ${source}`,
        chain: [],
      });
    }
  }

  for (const [key, binding] of bindings) {
    // A local's value resolves in the function that declares it.
    const at: GoResolutionEnv = binding.scope !== undefined ? { ...env, scope: binding.scope } : env;
    let disposition: GoRootDisposition = 'unproven';
    if (binding.typeText) disposition = classifyGoTypeText(binding.typeText, at, 0);
    else if (binding.value) disposition = classifyGoValue(binding.value, at, 0);

    if (disposition === 'handle') {
      prov.set(key, {
        identifier: binding.scope !== undefined ? key.slice(0, key.lastIndexOf('@')) : key,
        reason: 'binding',
        source: binding.typeText
          ? `declared ${binding.typeText}`
          : 'declared as a DB handle',
        chain: [],
      });
    }
  }

  return prov;
}
