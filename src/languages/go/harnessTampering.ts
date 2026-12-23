/**
 * Go harness tampering: `os.Exit` / `log.Fatal*` outside `main` and `init`
 * (revive `deep-exit`).
 */
import type { ASTNode } from '../types.js';
import type { Tampering } from '../../facts/tampering.js';

const GO_EXITS = new Set(['os.Exit', 'log.Fatal', 'log.Fatalf', 'log.Fatalln']);
const textOf = (source: string, n: ASTNode): string => source.slice(n.range[0], n.range[1]);
const compact = (s: string): string => s.replace(/\s+/g, '');

/**
 * The Go `os.Exit` / `log.Fatal*` calls outside `main` and `init`.
 * @param root - The file's AST root.
 * @param source - The file's source text.
 * @returns Each such call as a process-exit tampering; empty when there is none.
 */
export function findGoTampering(root: ASTNode, source: string): Tampering[] {
  const out: Tampering[] = [];
  const visit = (n: ASTNode, fn: string | undefined): void => {
    let inFn = fn;
    if (n.type === 'function_declaration' || n.type === 'method_declaration') {
      const id = n.children?.find((c) => c.type === 'identifier' || c.type === 'field_identifier');
      inFn = n.type === 'method_declaration' ? `method ${id ? textOf(source, id) : ''}` : id ? textOf(source, id) : '';
    }
    if (n.type === 'call_expression' && inFn !== undefined && inFn !== 'main' && inFn !== 'init') {
      const callee = n.children?.[0];
      const name = callee ? compact(textOf(source, callee)) : '';
      if (GO_EXITS.has(name)) out.push({ kind: 'process-exit', line: n.location.start.line, column: n.location.start.column + 1, construct: name, entryFile: false });
    }
    for (const c of n.children ?? []) visit(c, inFn);
  };
  visit(root, undefined);
  return out;
}
