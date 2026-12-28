/**
 * React components in one parsed file: each component's name, kind, props, hooks and imports, and the JSX elements it renders with their attributes.
 */

import { walkEach } from '../astWalk.js';
import type { ComponentMetadata, JsxElementDetail, JsxAttributeDetail, UnkeyedListElement } from '../../types.js';
import { isReactComponent, detectComponentType, getComponentName, extractHooks, extractPropTypes, extractComponentImports, isBuiltInHook, memoWrappedNames } from './reactDetection.js';
import { walkAST, getLineAndColumn, getNodeText } from '../adapterBridge.js';
import { calculateComplexity } from './complexitySyntax.js';
import { isExported } from './tsDeclarations.js';
import type { AST, ASTNode } from '../types.js';
import { isFunctionType } from '../tree-sitter/converter.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { TS_FUNCTION_SCOPES } from './functionNodes.js';
import { findChildOfType } from './astUtils.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/**
 * Configuration options for component scanning
 */
export interface ComponentScannerOptions {
  includeTests?: boolean;
  includeStories?: boolean;
  extractProps?: boolean;
  extractHooks?: boolean;
  extractImports?: boolean;
  detectComplexity?: boolean;
}

/** The scanner's defaults: test and story files skipped; props, hooks, imports and complexity read. */
export const DEFAULT_OPTIONS: ComponentScannerOptions = {
  includeTests: false,
  includeStories: false,
  extractProps: true,
  extractHooks: true,
  extractImports: true,
  detectComplexity: true
};

/**
 * Result of scanning a file for components
 */
export interface ComponentScanResult {
  filePath: string;
  components: ComponentMetadata[];
  imports: ComponentImport[];
  parseErrors?: string[];
  /** Names wrapped in or bound to `memo(…)` in this file, scanned as components or not. */
  memoNames?: string[];
}

/**
 * Scanner state for tracking context during traversal
 */
interface ScannerState {
  currentFile: string;
  components: ComponentMetadata[];
  imports: ComponentImport[];
  errors: string[];
}

/**
 * Component import information
 */
interface ComponentImport {
  name: string;
  path: string;
  isDefault: boolean;
  /** A bare specifier: a package, or a tsconfig alias only a reader with the project can resolve. */
  bare?: boolean;
  /** The module's name for it when the file names it otherwise: `default` for a default import, `Button` for `{ Button as B }`. */
  imported?: string;
}

// ---------------------------------------------------------------------------
// File scanning
// ---------------------------------------------------------------------------

/**
 * Scan an already-parsed file for React components.
 *
 * This is the scan body split out of {@link scanFile} so the phase model's
 * `react-component` producer can scan a `ParsedFile` it already holds — without
 * re-reading from disk or re-parsing. `ast` is the tree-sitter parse (`ast.root`
 * is the node the walk starts from); `content` is the source the node text is
 * sliced from; `filePath` stamps every component's identity. The phase producer
 * always passes `extractHooks: true`; the `hooks-naming` rule gates on
 * `checkHooksRules` itself.
 *
 * @param ast - Tree-sitter parse of the file (`ast.root` is the walk start).
 * @param content - Source text the node text is sliced from.
 * @param filePath - File path stamped onto every scanned component.
 * @param options - Scanner options (extract hooks/props/imports, complexity, etc.).
 * @returns Scan result with components, imports, and any parse errors.
 */
export function scanParsedFile(
  ast: AST,
  content: string,
  filePath: string,
  options: ComponentScannerOptions = DEFAULT_OPTIONS
): ComponentScanResult {
  const root = ast.root;
  const state: ScannerState = {
    currentFile: filePath,
    components: [],
    imports: [],
    errors: []
  };

  // Extract component imports if requested
  if (options.extractImports) {
    state.imports = extractComponentImports(root, content);
  }

  // Pre-scan: find function declarations that use built-in hooks
  // without starting with 'use' — these are hooks-naming violations
  // when called inside components.
  const hookUsingFunctions = options.extractHooks ? findHookUsingFunctions(root, content) : new Set<string>();

  // Every component node first, so a component's elements can stop at a
  // component nested in it (a render helper defined in its body): an element
  // belongs to the innermost component that renders it, and is reported once.
  const scanned = new Map<ASTNode, NonNullable<ReturnType<typeof scannedComponent>>>();
  walkAST(root, (node) => {
    const info = scannedComponent(node, content, options);
    if (info) scanned.set(node, info);
  });
  const componentNodes: ReadonlySet<ASTNode> = new Set(scanned.keys());
  // `export default memo(Row)`: Row's own declaration is plain, the export is memo.
  const memoByReference = memoWrappedNames(root, content);
  for (const info of scanned.values()) {
    if (info.componentType === 'functional' && memoByReference.has(info.componentName)) info.componentType = 'memo';
  }

  for (const [node, { componentType, componentName }] of scanned) {

    // getLineAndColumn returns 1-based via toSourceLocation — no compensation needed.
    const { line } = getLineAndColumn(node);
    const endLine = node.location?.end?.line ?? line;

    const component: ComponentMetadata = {
      name: componentName,
      filePath: state.currentFile,
      lineNumber: line,
      startLine: line,
      endLine: endLine,
      entityType: 'component',
      componentType,
      dependencies: [], // Will be populated later from imports
      purpose: `React ${componentType} component`,
      context: extractComponentContext(node, content),
      isExported: isComponentExported(node),
      body: getNodeText(node, content),
      ...(/^[a-z]/.test(componentName) ? { renderHelper: true } : {}),
    };

    // Extract hooks if functional component
    if (options.extractHooks && (componentType === 'functional' || componentType === 'memo' || componentType === 'forwardRef')) {
      component.hooks = extractHooks(node, content, hookUsingFunctions.size > 0 ? hookUsingFunctions : undefined);
    }

    // Extract props (tree-sitter: no TypeChecker — capability regression per plan Step 2.5)
    if (options.extractProps) {
      component.props = extractPropTypes(node, content);
      component.propsValidation = propsValidation(node, componentName, content);
    }

    // Extract JSX elements used
    component.jsxElements = extractJSXElements(node, content, componentNodes);
    component.jsxElementDetails = extractJSXElementDetails(node, content, componentNodes);
    component.unkeyedListElements = extractUnkeyedListElements(node, content, componentNodes);

    // Calculate complexity if requested
    if (options.detectComplexity) {
      component.complexity = calculateComplexity(componentFunction(node));
    }

    // Check for error boundary (class components)
    if (componentType === 'class') {
      component.hasErrorBoundary = hasErrorBoundaryMethods(node, content);
    }

    state.components.push(component);
  }

  return {
    filePath,
    components: state.components,
    imports: state.imports,
    parseErrors: state.errors.length > 0 ? state.errors : undefined,
    memoNames: [...memoByReference],
  };
}

// ---------------------------------------------------------------------------
// Helper functions
// ---------------------------------------------------------------------------

/**
 * A node the scanner reports as a component, with its type and name; null for
 * anything else (not a component, an anonymous `.map()` callback returning
 * JSX, or a test/story component the options leave out).
 * @param node - The node.
 * @param content - The file's source.
 * @param options - The scan options.
 * @returns Its component type and name, or null.
 */
function scannedComponent(
  node: ASTNode,
  content: string,
  options: ComponentScannerOptions,
): { componentType: NonNullable<ReturnType<typeof detectComponentType>>; componentName: string } | null {
  if (!isReactComponent(node, content)) return null;
  const componentType = detectComponentType(node, content);
  if (!componentType) return null;
  const componentName = getComponentName(node, content);
  if (!options.includeTests && componentName.includes('Test')) return null;
  if (!options.includeStories && componentName.includes('Story')) return null;
  if (componentName === 'AnonymousComponent') return null;
  return { componentType, componentName };
}

/** Visit `root` and its descendants, not descending into a node in `nested` (other than `root`). */
function walkOwn(root: ASTNode, nested: ReadonlySet<ASTNode> | undefined, visit: (node: ASTNode) => void): void {
  visit(root);
  for (const child of root.children ?? []) {
    if (nested?.has(child)) continue;
    walkOwn(child, nested, visit);
  }
}

/**
 * Extract context information about the component
 */
function extractComponentContext(node: ASTNode, sourceText: string): string {
  const { line } = getLineAndColumn(node);
  const endLine = node.location?.end?.line ?? line;
  const allLines = sourceText.split('\n');

  const contextLines: string[] = [];
  // Get up to 3 lines before the component for context
  for (let i = Math.max(0, line - 3); i < line; i++) {
    const textLine = allLines[i]?.trim();
    if (textLine && !textLine.startsWith('//') && !textLine.startsWith('/*')) {
      contextLines.push(textLine);
    }
  }

  // Also include first ~5 lines of the component body so accessibility and
  // performance checks can find patterns inside the component (e.g. <div onClick=...).
  const bodyStart = line;   // declaration line itself
  const bodyEnd = Math.min(endLine, bodyStart + 6); // declaration + up to 5 body lines
  for (let i = bodyStart; i <= bodyEnd && i < allLines.length; i++) {
    const textLine = allLines[i]?.trim();
    if (textLine) {
      contextLines.push(textLine);
    }
  }

  return contextLines.join(' ').substring(0, 500);
}

/**
 * Check if component is exported. Delegates to `isExported`, which stops at
 * the enclosing function body, so a component declared inside another
 * exported component is not an export.
 * @param node - The component's declaration node.
 * @returns True when the component is exported.
 */
export function isComponentExported(node: ASTNode): boolean {
  return isExported(node);
}

/**
 * Extract JSX elements used within a component.
 * @param node - The component's node.
 * @param content - The file's source text.
 * @param nested - Component nodes not to descend into: their elements are theirs.
 * @returns The distinct tag names (identifiers and member expressions) it renders.
 */
export function extractJSXElements(node: ASTNode, content: string, nested?: ReadonlySet<ASTNode>): string[] {
  const elements = new Set<string>();

  walkOwn(node, nested, (child) => {
    if (child.type === 'jsx_element') {
      const openTag = findChildOfType(child, 'jsx_opening_element');
      if (openTag) {
        const tagNameNode = openTag.children?.find(c =>
          c.type === 'identifier' || c.type === 'member_expression');
        if (tagNameNode) {
          elements.add(getNodeText(tagNameNode, content));
        }
      }
    } else if (child.type === 'jsx_self_closing_element') {
      const tagNameNode = child.children?.find(c =>
        c.type === 'identifier' || c.type === 'member_expression');
      if (tagNameNode) {
        elements.add(getNodeText(tagNameNode, content));
      }
    }
  });

  // A tag held in a local (`const Comp = asChild ? Slot : "button"`, shadcn's
  // Button) renders the intrinsic elements its string branches name.
  for (const [name, tags] of localTagBindings(node, nested)) {
    if (elements.has(name)) for (const tag of tags) elements.add(tag);
  }

  return Array.from(elements);
}

/** Capitalised locals bound to intrinsic tag names: `const Comp = asChild ? Slot.Root : "button"` → Comp → [button]. */
function localTagBindings(node: ASTNode, nested?: ReadonlySet<ASTNode>): Map<string, string[]> {
  const out = new Map<string, string[]>();
  walkOwn(node, nested, (child) => {
    if (child.type !== 'variable_declarator') return;
    const raw = getRawNode(child);
    const name = raw?.childForFieldName?.('name');
    const value = raw?.childForFieldName?.('value');
    if (name?.type !== 'identifier' || !value || !/^[A-Z]/.test(name.text)) return;
    const tags = valueTags(value);
    if (tags.length > 0) out.set(name.text, tags);
  });
  return out;
}

type RawNode = NonNullable<ReturnType<typeof getRawNode>>;

/** The intrinsic tags a value can evaluate to: a string, either branch of a
 *  conditional (never its condition: `kind === "button" ? Button : Link` is
 *  no button), either side of `??` / `||`, through parentheses. */
function valueTags(value: RawNode): string[] {
  switch (value.type) {
    case 'string': {
      const text = value.text.slice(1, -1);
      return /^[a-z][a-z0-9]*$/.test(text) ? [text] : [];
    }
    case 'parenthesized_expression':
    case 'as_expression':
    case 'satisfies_expression':
      // `("button" as const)`, `"button" satisfies Tag`: the value is the first part.
      return value.namedChildren[0] ? valueTags(value.namedChildren[0]) : [];
    case 'ternary_expression':
      return [value.childForFieldName?.('consequence'), value.childForFieldName?.('alternative')]
        .flatMap((b) => (b ? valueTags(b) : []));
    case 'binary_expression': {
      const op = value.childForFieldName?.('operator')?.text;
      if (op !== '??' && op !== '||') return [];
      return [value.childForFieldName?.('left'), value.childForFieldName?.('right')].flatMap((b) => (b ? valueTags(b) : []));
    }
    default:
      return [];
  }
}

/**
 * Extract structured JSX element details — tag name, opening-tag line, and
 * attributes — from a component's AST. Because this reads tree-sitter
 * `jsx_element` / `jsx_self_closing_element` nodes (never `comment` nodes),
 * JSX text inside a comment or string literal is not present, and every entry
 * carries its own 1-based source line for per-element anchoring.
 */
function extractJSXElementDetails(node: ASTNode, content: string, nested?: ReadonlySet<ASTNode>): JsxElementDetail[] {
  const details: JsxElementDetail[] = [];

  walkOwn(node, nested, (child) => {
    if (child.type !== 'jsx_element' && child.type !== 'jsx_self_closing_element') return;

    // For a paired element the tag + attributes live on the opening element;
    // a self-closing element carries them directly.
    const opening = child.type === 'jsx_element'
      ? findChildOfType(child, 'jsx_opening_element')
      : child;
    if (!opening) return;

    const tagNameNode = opening.children?.find(c =>
      c.type === 'identifier' || c.type === 'member_expression');
    if (!tagNameNode) return;

    const attributes = (opening.children ?? [])
      .filter(c => c.type === 'jsx_attribute')
      .map(attr => extractJsxAttributeDetail(attr, content));

    details.push({
      tagName: getNodeText(tagNameNode, content),
      line: opening.location.start.line,
      attributes,
    });
  });

  return details;
}


/**
 * The JSX elements an array-iterator callback returns without a `key` prop,
 * as eslint-plugin-react `jsx-key` reads them: the callback of `xs.map(cb)` or
 * `Array.from(xs, cb)`, its returned value (an arrow's expression body or each
 * `return` of its own body), through parentheses, `?:` branches and the right
 * side of `&&` / `||` / `??`. Shorthand fragments (`<>`) carry no key and are
 * not reported (jsx-key's default).
 *
 * @param node - The component's node.
 * @param content - The file's source.
 * @param nested - Component nodes not to descend into.
 * @returns Each unkeyed element, at its opening tag.
 */
function extractUnkeyedListElements(node: ASTNode, content: string, nested?: ReadonlySet<ASTNode>): UnkeyedListElement[] {
  const out: UnkeyedListElement[] = [];
  walkOwn(node, nested, (child) => {
    if (child.type !== 'call_expression') return;
    const found = iteratorCallback(child, content);
    if (!found) return;
    for (const element of returnedJsx(found.callback)) {
      const opening = element.type === 'jsx_element' ? findChildOfType(element, 'jsx_opening_element') : element;
      const tag = opening?.children?.find((c) => c.type === 'identifier' || c.type === 'member_expression');
      if (!opening || !tag) continue; // a shorthand fragment
      const keyed = (opening.children ?? []).some((c) => c.type === 'jsx_attribute' && extractJsxAttributeDetail(c, content).name === 'key');
      if (!keyed) out.push({ tagName: getNodeText(tag, content), line: opening.location.start.line, column: opening.location.start.column, iterator: found.iterator });
    }
  });
  return out;
}

/** The callback of `xs.map(cb)` or `Array.from(xs, cb)`, when it is a function. */
function iteratorCallback(call: ASTNode, content: string): { callback: ASTNode; iterator: string } | undefined {
  const [callee, args] = call.children ?? [];
  if (callee?.type !== 'member_expression' || args?.type !== 'arguments') return undefined;
  const property = callee.children?.find((c) => c.type === 'property_identifier');
  const object = callee.children?.[0];
  const argList = (args.children ?? []).filter((c) => c.type !== '(' && c.type !== ')' && c.type !== ',');
  const method = property ? getNodeText(property, content) : '';
  let callback: ASTNode | undefined;
  let iterator = '';
  if (method === 'map') {
    callback = argList[0];
    iterator = '.map()';
  } else if (method === 'from' && object && getNodeText(object, content) === 'Array') {
    callback = argList[1];
    iterator = 'Array.from()';
  }
  return callback && TS_FUNCTION_SCOPES.has(callback.type) ? { callback, iterator } : undefined;
}

/** The JSX a function returns: its expression body, or each `return` of its own body. */
function returnedJsx(fn: ASTNode): ASTNode[] {
  const body = fn.children?.[fn.children.length - 1];
  if (!body) return [];
  if (body.type !== 'statement_block') return jsxIn(body);
  const out: ASTNode[] = [];
  walkEach<ASTNode>(body, (x) => x.children, (n) => {
    if (n !== body && TS_FUNCTION_SCOPES.has(n.type)) return false; // a nested function's returns are its own
    if (n.type === 'return_statement') {
      const value = n.children?.find((c) => c.type !== 'return' && c.type !== ';');
      if (value) out.push(...jsxIn(value));
      return false;
    }
  });
  return out;
}

/** The JSX elements an expression evaluates to: itself, or through `( )`, `?:` and `&&`/`||`/`??`. */
function jsxIn(expr: ASTNode): ASTNode[] {
  const parts = (expr.children ?? []).filter((c) => !['(', ')', '?', ':', '&&', '||', '??'].includes(c.type));
  switch (expr.type) {
    case 'jsx_element':
    case 'jsx_self_closing_element':
      return [expr];
    case 'parenthesized_expression':
      return parts[0] ? jsxIn(parts[0]) : [];
    case 'ternary_expression':
      return [...(parts[1] ? jsxIn(parts[1]) : []), ...(parts[2] ? jsxIn(parts[2]) : [])];
    case 'binary_expression':
      return parts[1] ? jsxIn(parts[1]) : [];
    default:
      return [];
  }
}

/** Extract a single `jsx_attribute` into name + line + value shape. */
function extractJsxAttributeDetail(attr: ASTNode, content: string): JsxAttributeDetail {
  const nameNode = attr.children?.find(c =>
    c.type === 'property_identifier' || c.type === 'identifier');
  const name = nameNode ? getNodeText(nameNode, content) : '';

  const valueNode = attr.children?.find(c =>
    c.type === 'string' || c.type === 'jsx_expression');

  let valueKind: JsxAttributeDetail['valueKind'] = 'none';
  if (valueNode?.type === 'string') {
    valueKind = 'string';
  } else if (valueNode?.type === 'jsx_expression') {
    // Skip the surrounding `{` / `}` tokens if the grammar exposes them, then
    // classify by the expression's root node type.
    const expr = valueNode.children?.find(c => c.type !== '{' && c.type !== '}');
    if (!expr) {
      valueKind = 'other';
    } else if (expr.type === 'arrow_function') {
      valueKind = 'arrow';
    } else if (expr.type === 'function_expression') {
      valueKind = 'function';
    } else if (expr.type === 'identifier') {
      valueKind = 'identifier';
    } else {
      valueKind = 'other';
    }
  }

  // A string value's text, unquoted (`role="button"` → `button`).
  const value = valueNode?.type === 'string' ? getNodeText(valueNode, content).slice(1, -1) : undefined;
  return { name, line: attr.location.start.line, valueKind, ...(value !== undefined ? { value } : {}) };
}

/**
 * Scan the full file AST for function declarations whose body contains
 * built-in React hook calls but whose name does NOT start with 'use'.
 * Returns their names so checkHooksRules can flag calls to them as
 * hooks-naming violations.
 */
function findHookUsingFunctions(root: ASTNode, content: string): Set<string> {
  const hookUsingFns = new Set<string>();

  walkAST(root, (node) => {
    if (node.type !== 'function_declaration') return;
    const nameNode = findChildOfType(node, 'identifier');
    if (!nameNode) return;
    const name = getNodeText(nameNode, content);
    // Already properly named — skip
    if (name.startsWith('use')) return;

    // Check if the function body calls any built-in hook
    let callsHook = false;
    walkAST(node, (inner) => {
      if (callsHook) return; // early exit
      if (inner.type !== 'call_expression') return;
      const callee = inner.children?.[0];
      if (!callee) return;

      // Direct import: useState(), useEffect(), etc.
      if (callee.type === 'identifier' && isBuiltInHook(getNodeText(callee, content))) {
        callsHook = true;
      }
      // React.useState, React.useEffect, etc.
      // tree-sitter: member_expression = [identifier, '.', property_identifier]
      else if (callee.type === 'member_expression') {
        const object = callee.children?.[0];
        const property = callee.children?.find(c => c.type === 'property_identifier');
        if (object && property &&
            object.type === 'identifier' && getNodeText(object, content) === 'React' &&
            isBuiltInHook(getNodeText(property, content))) {
          callsHook = true;
        }
      }
    });

    if (callsHook) {
      hookUsingFns.add(name);
    }
  });

  return hookUsingFns;
}

/**
 * The function a component node holds: the node itself for `function X()`, the
 * arrow or function a declaration (`const X = () => …`) or a wrapper call
 * (`memo(() => …)`) holds, a class component's `render`, so its complexity is
 * that function's own.
 *
 * @param node - A component node.
 * @returns The first function-like node at or under it, or the node itself.
 */
function componentFunction(node: ASTNode): ASTNode {
  // A class component renders from `render`; its other methods are methods.
  if (node.type === 'class_declaration' || node.type === 'class') {
    const render = (findChildOfType(node, 'class_body')?.children ?? [])
      .find((m) => {
        const name = m.type === 'method_definition' ? findChildOfType(m, 'property_identifier') : undefined;
        return name !== undefined && getRawNode(name).text === 'render';
      });
    return render ?? node;
  }
  const queue: ASTNode[] = [node];
  for (let n = queue.shift(); n; n = queue.shift()) {
    if (isFunctionType(n.type)) return n;
    queue.push(...(n.children ?? []));
  }
  return node;
}

/** A props annotation that checks nothing: `: any`, or a component type over `any` (`React.FC<any>`). */
const ANY_TYPE = /^:\s*(any|[\w.]*(FC|FunctionComponent|ComponentType)\s*<\s*any\s*>)\s*$/;

/**
 * How a component's props are validated. A component that takes no props needs
 * none; a type on its props parameter (or a typed declaration such as
 * `React.FC<Props>`, or `Component<Props>`) validates them; so does a
 * `Name.propTypes = …` assignment or a `static propTypes`. A type of `any`
 * (`props: any`, `React.FC<any>`, `Component<any>`) checks nothing, so it is
 * unvalidated, as is anything else.
 * @param node - The component's node.
 * @param name - The component's name.
 * @param content - The file source.
 * @returns The verdict.
 */
function propsValidation(node: ASTNode, name: string, content: string): NonNullable<ComponentMetadata['propsValidation']> {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const assignsPropTypes = new RegExp(`\\b${escaped}\\.propTypes\\s*=`).test(content);
  if (node.type === 'class_declaration' || node.type === 'class') {
    const text = getNodeText(node, content);
    if (assignsPropTypes || /\bstatic\s+propTypes\b/.test(text)) return 'prop-types';
    if (/\bextends\s+[\w.]*Component\s*<(?!\s*any\s*[,>])/.test(text)) return 'typed';
    return /\bthis\.props\b/.test(text) ? 'unvalidated' : 'no-props';
  }
  const fn = componentFunction(node);
  const params = findChildOfType(fn, 'formal_parameters');
  // `props => …` has a bare identifier where the parameter list would be.
  const first = params ? params.children?.[0] : fn.children?.find((c) => c.type === 'identifier');
  if (!first) return 'no-props';
  const declarator = node.type === 'variable_declarator' ? node : findChildOfType(node, 'variable_declarator');
  const annotations = [findChildOfType(first, 'type_annotation'), declarator ? findChildOfType(declarator, 'type_annotation') : undefined]
    .filter((a): a is ASTNode => a !== undefined)
    .map((a) => getNodeText(a, content));
  if (annotations.some((text) => !ANY_TYPE.test(text))) return 'typed';
  return assignsPropTypes ? 'prop-types' : 'unvalidated';
}

/**
 * Check if class component has error boundary methods
 */
function hasErrorBoundaryMethods(node: ASTNode, content: string): boolean {
  if (node.type !== 'class_declaration') return false;

  const errorBoundaryMethods = ['componentDidCatch', 'getDerivedStateFromError'];
  const methodNames = new Set<string>();

  const classBody = findChildOfType(node, 'class_body');
  for (const member of classBody?.children ?? []) {
    if (member.type !== 'method_definition') continue;
    // tree-sitter-typescript names class methods with a `property_identifier`
    // (not `identifier`), and private methods with `private_property_identifier`.
    const nameNode =
      findChildOfType(member, 'property_identifier') ??
      findChildOfType(member, 'private_property_identifier') ??
      findChildOfType(member, 'identifier');
    if (nameNode) {
      methodNames.add(getNodeText(nameNode, content));
    }
  }

  return errorBoundaryMethods.some(method => methodNames.has(method));
}
