/**
 * The TypeScript / JavaScript walk behind the function index: which nodes are
 * rows (declarations, class methods, arrows bound to a name, React components)
 * and how each is named. The shared reader (readers/functionIndex.ts) builds the
 * rows themselves and passes its builder in as `rowFor`.
 */
import type { ReaderFile } from '../readerFile.js';
import type { FunctionIndexFact } from '../../facts/functionIndex.js';
import type { ASTNode } from '../types.js';
import type { RowFor } from '../readers/functionIndex.js';
import { walkAST, getNodeText, getFieldNode } from '../adapterBridge.js';
import { isExported } from './tsDeclarations.js';
import { isReactComponent, detectComponentType, getComponentName } from './reactDetection.js';
import { tsClassMethod } from './tsClassMethod.js';

/** A function/method node's name — `name` field first (works for both
 *  `function_declaration` and `method_definition`, whose name is a
 *  `property_identifier`, not an `identifier`), then the identifier children.
 *  Mirrors `clNodeName` in pipelineAdapters.ts. */
function nodeName(node: ASTNode, sourceCode: string): string | undefined {
  const field = getFieldNode(node, 'name');
  if (field) {
    const text = getNodeText(field, sourceCode);
    if (text) return text;
  }
  const id = node.children?.find((c) => c.type === 'identifier')
    ?? node.children?.find((c) => c.type === 'property_identifier');
  return id ? getNodeText(id, sourceCode) : undefined;
}

/**
 * TypeScript / JavaScript functions, arrows, class methods and React components.
 *
 * @param file - The parsed file.
 * @param rowFor - Builds one row from a function-like node (the shared row builder).
 * @param importsReact - Whether the file imports `react` (a `.js` file's components count only then).
 * @returns One row per function, arrow, class method or component.
 */
export function tsFunctionIndex(file: ReaderFile, rowFor: RowFor, importsReact: boolean): FunctionIndexFact[] {
  const root = file.ast.root;
  const filePath = file.file;
  const sourceCode = file.source;
  const entries: FunctionIndexFact[] = [];

  // Pass 1 — named function declarations and class methods.
  walkAST(root, (node) => {
    if (node.type === 'function_declaration') {
      const name = nodeName(node, sourceCode);
      if (!name) return;
      entries.push(rowFor(node, name, 'function', null));
    } else if (node.type === 'method_definition') {
      // A class method is a row, named by the method and carrying its class as
      // the receiver, so a call through `this` follows it (as a Go method does).
      // It is not a module export — the module exports the class — so the
      // export-reading rules (naming, export-shape) never count it.
      const method = tsClassMethod(node);
      if (!method) return;
      const entry = rowFor(node, method.name, 'method', null, false);
      entries.push({ ...entry, receiver: { name: 'this', type: method.owner } });
    }
  });

  // Pass 2 — arrow functions assigned to variables. The export status is read
  // from the `variable_declarator`, not the arrow (matches the visitor).
  walkAST(root, (node) => {
    if (node.type !== 'variable_declarator') return;
    const nameNode = node.children?.find((c) => c.type === 'identifier');
    const arrowFunc = node.children?.find((c) => c.type === 'arrow_function');
    if (!nameNode || !arrowFunc) return;
    const name = getNodeText(nameNode, sourceCode);
    if (!name) return;
    entries.push(rowFor(arrowFunc, name, 'function', null, isExported(node)));
  });

  // Pass 3 — React component detection. Upgrade an existing entry (function /
  // arrow declared with the component's name) or append a new one (class
  // component, function_expression, memo/forwardRef wrapper).
  if (
    filePath.endsWith('.tsx') ||
    filePath.endsWith('.jsx') ||
    (filePath.endsWith('.js') && importsReact)
  ) {
    walkAST(root, (node) => {
      if (!isReactComponent(node, sourceCode)) return;
      const ct = detectComponentType(node, sourceCode);
      if (!ct) return;
      const cName = getComponentName(node, sourceCode);
      if (!cName || cName === 'AnonymousComponent') return;

      const existing = entries.find((f) => f.name === cName);
      if (existing) {
        existing.entityType = 'component';
        existing.componentType = ct;
      } else {
        entries.push(rowFor(node, cName, 'component', ct));
      }
    });
  }

  return entries;
}

/**
 * The capitalised JSX element names a tree renders (`<Price/>`, `<Price>`).
 *
 * @param root - The tree to walk.
 * @param sourceCode - The file's source text.
 * @returns The rendered component names, in source order.
 */
export function tsRenderedComponents(root: ASTNode, sourceCode: string): string[] {
  const names: string[] = [];
  walkAST(root, (node) => {
    if (node.type !== 'jsx_self_closing_element' && node.type !== 'jsx_opening_element') return;
    const tag = node.children?.find((c) => c.type === 'identifier' || c.type === 'member_expression');
    const name = tag ? getNodeText(tag, sourceCode).split('.').pop() : undefined;
    if (name && /^[A-Z]/.test(name)) names.push(name);
  });
  return names;
}
