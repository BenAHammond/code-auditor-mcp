/**
 * An unawaited call to an async function declared in the repo, as
 * typescript-eslint `no-floating-promises` defines a floating promise: a
 * statement whose value is a promise nothing handles. A rejection then goes
 * unhandled and the work races whatever follows. Without the type checker,
 * "returns a promise" is read from the callee's declaration: a function
 * declared `async`, or annotated `: Promise<…>`, in the same file or exported
 * from an in-repo module the file imports (read from disk). A callee that
 * resolves to neither is not judged.
 *
 * Handled, as the rule counts it, so not reported: `await`, `return`, `void`,
 * a `.then`/`.catch` chain, and a result assigned or passed on: only a bare
 * expression statement floats.
 */
import * as path from 'node:path';
import type { ASTNode } from '../languages/types.js';
import { tsBindings, TS_EXTENSIONS, readText } from './deprecatedCalls.js';

/** One bare call statement whose callee may return a promise. */
export interface FloatingCall {
  line: number;
  column: number;
  callee: string;
  /** Set when the callee is declared async in this file. */
  local: boolean;
  /** For an imported callee: its exported name and module specifier. */
  imported?: string;
  specifier?: string;
}

const FUNCTIONS = new Set(['arrow_function', 'function_expression', 'function']);
const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);

/**
 * Whether a function node is declared async or annotated to return a Promise.
 * @param fn - The function node.
 * @param source - The file's source text.
 * @returns True for `async` or a `: Promise<…>` return annotation.
 */
function returnsPromise(fn: ASTNode, source: string): boolean {
  if ((fn.children ?? []).some((c) => c.type === 'async')) return true;
  const annotation = fn.children?.find((c) => c.type === 'type_annotation');
  return annotation !== undefined && /^:\s*Promise\s*</.test(textOf(source, annotation));
}

/**
 * Names this file declares as promise-returning functions.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The function names.
 */
function asyncNames(root: ASTNode, source: string): Set<string> {
  const names = new Set<string>();
  const visit = (n: ASTNode): void => {
    if (n.type === 'function_declaration' && returnsPromise(n, source)) {
      const id = n.children?.find((c) => c.type === 'identifier');
      if (id) names.add(textOf(source, id));
    } else if (n.type === 'variable_declarator') {
      const [id, ...rest] = n.children ?? [];
      const fn = rest.find((c) => FUNCTIONS.has(c.type));
      if (id?.type === 'identifier' && fn && returnsPromise(fn, source)) names.add(textOf(source, id));
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(root);
  return names;
}

/**
 * Every bare call statement of a local async function or an imported binding.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns The calls, in source order; imported ones still need their declaration resolved.
 */
export function findFloatingCalls(root: ASTNode, source: string): FloatingCall[] {
  const local = asyncNames(root, source);
  const bindings = tsBindings(root, source);
  const out: FloatingCall[] = [];
  const visit = (n: ASTNode): void => {
    if (n.type === 'expression_statement') {
      const call = (n.children ?? []).find((c) => c.type !== ';' && c.type !== 'comment');
      const callee = call?.type === 'call_expression' ? call.children?.[0] : undefined;
      if (call && callee?.type === 'identifier') {
        const name = textOf(source, callee);
        const at = { line: call.location.start.line, column: call.location.start.column + 1, callee: name };
        if (local.has(name)) out.push({ ...at, local: true });
        else if (bindings.has(name)) out.push({ ...at, local: false, ...bindings.get(name) });
      }
    }
    for (const c of n.children ?? []) visit(c);
  };
  visit(root);
  return out;
}

/** Resolves an imported callee to whether its declaration returns a promise, caching each module. */
export class AsyncExportResolver {
  private readonly modules = new Map<string, Set<string> | null>();

  /**
   * Whether the imported callee is declared async (or `: Promise<…>`) in its module.
   * @param file - The calling file's absolute path.
   * @param call - The floating call.
   * @returns True when the declaration returns a promise.
   */
  isAsync(file: string, call: FloatingCall): boolean {
    if (call.local) return true;
    if (!call.specifier || !call.imported) return false;
    const base = path.resolve(path.dirname(file), call.specifier.replace(/\.(m?js|jsx)$/, ''));
    for (const ext of TS_EXTENSIONS) {
      const names = this.asyncExports(base + ext);
      if (names) return names.has(call.imported);
    }
    return false;
  }

  /**
   * The promise-returning exports of a module.
   * @param target - The module's candidate path.
   * @returns The export names, or null when the file cannot be read.
   */
  private asyncExports(target: string): Set<string> | null {
    if (this.modules.has(target)) return this.modules.get(target) ?? null;
    const source = readText(target);
    let names: Set<string> | null = null;
    if (source !== null) {
      names = new Set();
      const decls = [
        /export\s+(default\s+)?async\s+function\s*\*?\s*([\w$]*)/g,
        /export\s+(default\s+)?function\s*([\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*:\s*Promise\s*</g,
        /export\s+()const\s+([\w$]+)\s*(?::[^=]*)?=\s*async\b/g,
      ];
      for (const decl of decls) for (const m of source.matchAll(decl)) names.add(m[1] ? 'default' : m[2]);
    }
    this.modules.set(target, names);
    return names;
  }
}

/**
 * The floating calls whose callee returns a promise: local ones, and imported
 * ones whose declaring module says so. The modules are read here, in the
 * producer layer, so the floating-promise rule judges plain data.
 * @param calls - The floating-call facts of every file.
 * @param projectRoot - The audited project's root; fact paths resolve against it.
 * @returns The promise-returning calls, in fact order.
 */
export function asyncFloatingCalls<C extends FloatingCall & { file: string }>(calls: readonly C[], projectRoot: string): C[] {
  const resolver = new AsyncExportResolver();
  return calls.filter((c) => resolver.isAsync(path.resolve(projectRoot, c.file), c));
}
