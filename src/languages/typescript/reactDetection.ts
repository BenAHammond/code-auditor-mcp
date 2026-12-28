/**
 * React Component Detection Utilities
 * Provides AST-based detection of React components and their properties
 *
 * ## Migration: TypeScript Compiler API → tree-sitter
 *
 * ### Capability regressions (documented per Spec 08 plan Step 2.5):
 *
 * | Check                    | TS API approach                     | tree-sitter approach              | Honest outcome |
 * |--------------------------|-------------------------------------|-----------------------------------|----------------|
 * | Prop type from interface | `checker.getTypeAtLocation()`       | Parse type annotation as string   | Recovers for inline types; loses cross-file interface resolution |
 * | `PropTypes.oneOf`        | Type string from checker            | Match call pattern textually      | Full parity — doesn't need checker |
 * | Symbol resolution        | `checker.getSymbolAtLocation()`     | Not possible without checker      | Lost — falls through to parameter destructuring heuristics |
 */

import type { ASTNode } from '../types.js';
import { findNodes, getNodeText, getLineAndColumn } from '../adapterBridge.js';
import { hasModifier } from './tsDeclarations.js';
import { ComponentMetadata, ComponentImport, HookUsage, PropDefinition } from '../../types.js';
import { findChildOfType } from './astUtils.js';
import { walkEach } from '../astWalk.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Check if a tree-sitter node type is a function-like declaration. */
function isFunctionType(type: string): boolean {
  return type === 'function_declaration' || type === 'function_expression' || type === 'arrow_function';
}

/** Check if a tree-sitter node type is a JSX node. */
function isJsxType(type: string): boolean {
  return type === 'jsx_element' || type === 'jsx_self_closing_element';
}

/**
 * Check if a name follows React component naming convention (PascalCase)
 */
function isComponentName(name: string): boolean {
  return /^[A-Z][a-zA-Z0-9]*$/.test(name);
}

/**
 * Check if a hook name is a built-in React hook
 *
 * @param hookName - The hook name to check.
 * @returns True when the name is a built-in React hook.
 */
export function isBuiltInHook(hookName: string): boolean {
  const builtInHooks = [
    'useState', 'useEffect', 'useContext', 'useReducer', 'useCallback',
    'useMemo', 'useRef', 'useImperativeHandle', 'useLayoutEffect',
    'useDebugValue', 'useId', 'useDeferredValue', 'useTransition',
    'useSyncExternalStore', 'useInsertionEffect'
  ];
  return builtInHooks.includes(hookName);
}

// ---------------------------------------------------------------------------
// Component detection
// ---------------------------------------------------------------------------

/**
 * Check if a node is any type of React component
 */
export function isReactComponent(node: ASTNode, sourceCode: string): boolean {
  return isFunctionalComponent(node) || isClassComponent(node, sourceCode);
}

/**
 * Check if a node is a functional React component
 *
 * @param node - The AST node to check.
 * @returns True when the node represents a functional component.
 */
export function isFunctionalComponent(node: ASTNode): boolean {
  if (node.type === 'function_declaration' || node.type === 'function_expression') {
    return returnsJSX(node);
  }

  if (node.type === 'arrow_function') {
    // `const X = () => <jsx/>` is one component, held by the declaration below;
    // counting its arrow too reported every finding on it twice.
    if (initialisesDeclaration(node)) return false;
    return returnsJSX(node);
  }

  // Check for variable declarations with arrow functions
  // tree-sitter: lexical_declaration / variable_declaration → variable_declarator
  if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
    const declarator = findChildOfType(node, 'variable_declarator');
    if (declarator) {
      // Find the value/initializer (non-identifier child)
      const initializer = declarator.children?.find(c => c.type !== 'identifier' && c.type !== 'type_annotation');
      if (initializer && initializer.type === 'arrow_function') {
        return returnsJSX(initializer);
      }
    }
  }

  return false;
}

/**
 * Whether an arrow function is the value of a `const`/`let`/`var` declarator
 * directly (not wrapped in `memo(…)` or another call), so the declaration is
 * the component's node.
 *
 * @param node - An `arrow_function` node.
 * @returns True when its parent is a variable declarator inside a declaration.
 */
function initialisesDeclaration(node: ASTNode): boolean {
  const declarator = node.parent;
  const declaration = declarator?.parent;
  return declarator?.type === 'variable_declarator'
    && (declaration?.type === 'lexical_declaration' || declaration?.type === 'variable_declaration');
}

/**
 * Check if a node returns JSX elements
 *
 * @param node - The AST node to scan for JSX.
 * @returns True when the node contains JSX elements.
 */
export function returnsJSX(node: ASTNode): boolean {
  // Check for JSX elements anywhere in the subtree
  const jsxNodes = findNodes(node, n => isJsxType(n.type));
  if (jsxNodes.length > 0) return true;

  // Check for return statements containing JSX
  const returnNodes = findNodes(node, n => n.type === 'return_statement');
  for (const ret of returnNodes) {
    for (const child of ret.children ?? []) {
      if (isJsxType(child.type)) return true;
    }
  }

  return false;
}

/**
 * Check if a node is a class component extending React.Component
 *
 * @param node - The AST node to check.
 * @param sourceCode - The original source text for name extraction.
 * @returns True when the node is a class extending React.Component.
 */
export function isClassComponent(node: ASTNode, sourceCode: string): boolean {
  if (node.type !== 'class_declaration') return false;

  // Check heritage clauses for extends React.Component / PureComponent.
  // tree-sitter-typescript nests heritage as `class_heritage` → `extends_clause`;
  // older grammars used a flat `heritage_clause` — handle both. `implements_clause`
  // must NOT count as a React base (implementing an interface is not extending).
  for (const child of node.children ?? []) {
    if (child.type !== 'class_heritage') continue;

    for (const clause of child.children ?? []) {
      if (clause.type !== 'extends_clause') continue;

      for (const typeNode of clause.children ?? []) {
        if (isReactComponentBaseType(typeNode, sourceCode)) return true;
      }
    }
  }

  return false;
}

/**
 * True when a heritage-clause type names `Component`/`PureComponent`, with or
 * without a `React.` qualifier and with or without generic type arguments
 * (e.g. `Component`, `React.Component`, `Component<Props>`,
 * `React.Component<Props, State>`).  `generic_type` (type + `type_arguments`)
 * is otherwise missed — `extends Component<{ children }, State>` was not
 * recognised as a class component, so error boundaries that extend
 * `Component<Props>` were dropped from `detectComponentType`.
 */
function isReactComponentBaseType(typeNode: ASTNode, sourceCode: string): boolean {
  // identifier: `Component` / `PureComponent`
  if (typeNode.type === 'identifier') {
    const name = getNodeText(typeNode, sourceCode);
    return name === 'Component' || name === 'PureComponent';
  }

  // member_expression: `React.Component` / `React.PureComponent`
  if (typeNode.type === 'member_expression') {
    const parts = typeNode.children ?? [];
    const obj = parts[0];
    const prop = parts[parts.length - 1];
    return obj?.type === 'identifier' && getNodeText(obj, sourceCode) === 'React' &&
      prop?.type === 'property_identifier' &&
      (getNodeText(prop, sourceCode) === 'Component' || getNodeText(prop, sourceCode) === 'PureComponent');
  }

  // generic_type: `Component<Props>` / `React.Component<Props>` — the base
  // type name is the first named child, before the `type_arguments`.
  if (typeNode.type === 'generic_type') {
    const name = typeNode.children?.[0];
    return name ? isReactComponentBaseType(name, sourceCode) : false;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Hook extraction
// ---------------------------------------------------------------------------

/**
 * Extract hooks usage from a component node.
 *
 * @param node           The component AST node to scan for hook calls.
 * @param hookUsingFns   Optional set of function names declared in the file
 *                       that call built-in hooks but don't start with 'use'.
 *                       These are captured so checkHooksRules can flag the
 *                       naming violation at the call site.
 * @param sourceCode - The original source text for name extraction.
 * @returns The hook usages found within the component.
 */
export function extractHooks(node: ASTNode, sourceCode: string, hookUsingFns?: Set<string>): HookUsage[] {
  const hooks: HookUsage[] = [];

  // Find all call expressions in the component
  const callExprs = findNodes(node, n => n.type === 'call_expression');

  for (const call of callExprs) {
    // The expression being called is the first child (identifier or member_expression)
    const callee = call.children?.[0];
    if (!callee) continue;

    if (callee.type === 'identifier') {
      const name = getNodeText(callee, sourceCode);
      if (name.startsWith('use')) {
        const { line } = getLineAndColumn(callee);
        hooks.push({
          name,
          line,
          customHook: !isBuiltInHook(name)
        });
      } else if (hookUsingFns && hookUsingFns.has(name)) {
        // Capture calls to functions that use hooks internally but
        // don't start with 'use' — these are hooks-naming violations.
        const { line } = getLineAndColumn(callee);
        hooks.push({
          name,
          line,
          customHook: true
        });
      }
    } else if (callee.type === 'member_expression') {
      // React.useState, React.useEffect, etc.
      // tree-sitter: member_expression = [identifier, '.', property_identifier]
      const object = callee.children?.[0];
      const property = callee.children?.find(c => c.type === 'property_identifier');
      if (object && property &&
          object.type === 'identifier' && getNodeText(object, sourceCode) === 'React') {
        const name = getNodeText(property, sourceCode);
        if (name.startsWith('use')) {
          const { line } = getLineAndColumn(callee);
          hooks.push({
            name,
            line,
            customHook: !isBuiltInHook(name)
          });
        }
      }
    }
  }

  return hooks;
}

// ---------------------------------------------------------------------------
// Prop type extraction
// ---------------------------------------------------------------------------

/**
 * Extract props from a TypeScript type literal / object_type node.
 */
function extractPropsFromTypeLiteral(typeLiteral: ASTNode, sourceCode: string): PropDefinition[] {
  const props: PropDefinition[] = [];

  for (const member of typeLiteral.children ?? []) {
    if (member.type !== 'property_signature') continue;

    const nameNode = member.children?.find(c => c.type === 'identifier' || c.type === 'property_identifier');
    if (!nameNode) continue;

    const typeChild = member.children?.find(c => c.type === 'type_annotation');
    const typeStr = typeChild ? getNodeText(typeChild, sourceCode) : 'any';

    // Check for optional marker
    const hasQuestion = hasModifier(member, '?');

    props.push({
      name: getNodeText(nameNode, sourceCode),
      type: typeStr,
      required: !hasQuestion,
      hasDefault: false
    });
  }

  return props;
}

/**
 * Extract prop types from a component (TypeScript interfaces/types)
 *
 * NOTE: Cross-file interface resolution via TypeChecker is NOT available
 * with tree-sitter. We recover inline types and parameter destructuring,
 * but type references (e.g. `React.FC<Props>`) without inline definition
 * will fall through to parameter heuristics.
 *
 * @param node - The component node to extract prop types from.
 * @param sourceCode - The original source text for type extraction.
 * @returns The extracted prop definitions.
 */
function extractPropsFromObjectPattern(
  pattern: ASTNode,
  sourceCode: string,
  allowPairPattern: boolean,
): PropDefinition[] {
  const out: PropDefinition[] = [];
  for (const element of pattern.children ?? []) {
    if (element.type !== 'shorthand_property_identifier_pattern' &&
        !(allowPairPattern && element.type === 'pair_pattern')) continue;

    // shorthand_property_identifier_pattern has no children — the name IS the node
    const nameNode = element.type === 'shorthand_property_identifier_pattern'
      ? element
      : element.children?.find(c =>
          c.type === 'identifier' || c.type === 'property_identifier');

    if (!nameNode) continue;

    const hasRest = hasModifier(element, '...');
    const hasDefault = element.children?.some(c => c.type !== 'identifier' && c.type !== 'property_identifier') ?? false;

    out.push({
      name: getNodeText(nameNode, sourceCode),
      type: 'any',
      required: !hasRest && !hasDefault,
      hasDefault
    });
  }
  return out;
}

/**
 * Extract the props a React component declares, across the three declaration
 * forms: `const C: React.FC<Props> = ...`, a plain function/arrow component
 * whose first parameter is a destructured object or type-annotated object, and
 * a class component whose `extends` clause carries a `Props` reference.
 *
 * @param node - The component node to extract prop types from.
 * @param sourceCode - The original source text for type extraction.
 * @returns The extracted prop definitions.
 */
export function extractPropTypes(node: ASTNode, sourceCode: string): PropDefinition[] {
  const props: PropDefinition[] = [];

  // Handle variable declarations with type annotations (e.g., const Button: React.FC<Props>)
  if (node.type === 'variable_declarator') {
    const initializer = node.children?.find(c => c.type !== 'identifier' && c.type !== 'type_annotation');

    // If there's a type annotation, extract props from destructured parameters
    if (initializer && (initializer.type === 'arrow_function' || initializer.type === 'function_expression')) {
      const params = findChildOfType(initializer, 'formal_parameters');
      if (params) {
        const firstParam = params.children?.[0];
        if (firstParam) {
          // Check for destructured parameter (object pattern) — treesitter wraps
          // destructured params in required_parameter, so look inside it.
          const pattern = findChildOfType(firstParam, 'object_pattern');
          if (pattern) {
            props.push(...extractPropsFromObjectPattern(pattern, sourceCode, true));
          }
        }
      }
    }
  }

  // For functional components, check the first parameter
  if (isFunctionType(node.type)) {
    const params = findChildOfType(node, 'formal_parameters');
    if (params) {
      const firstParam = params.children?.[0];
      if (firstParam) {
        // Check if parameter is destructured — tree-sitter wraps in required_parameter
        const pattern = findChildOfType(firstParam, 'object_pattern');
        if (pattern) {
          props.push(...extractPropsFromObjectPattern(pattern, sourceCode, false));
        }

        // Extract props from type annotation on parameter.
        // tree-sitter wraps type annotations as: ':' (anonymous) + the actual type node.
        // children[0] is the ':' separator, not the type — find object_type specifically.
        const typeAnnot = findChildOfType(firstParam, 'type_annotation');
        if (typeAnnot) {
          const typeNode = typeAnnot.children?.find(c =>
            c.type === 'object_type');
          if (typeNode) {
            props.push(...extractPropsFromTypeLiteral(typeNode, sourceCode));
          }
          // NOTE: type_reference (interface references) can't be resolved
          // without TypeChecker — this is a known tree-sitter limitation.
        }
      }
    }
  }

  // For class components, check Props in extends clause
  if (node.type === 'class_declaration') {
    for (const child of node.children ?? []) {
      if (child.type !== 'class_heritage') continue;

      for (const clause of child.children ?? []) {
        if (clause.type !== 'extends_clause') continue;

        // `extends Component<Props>` — tree-sitter-typescript puts the base type
        // (`identifier`/`member_expression`) and its `type_arguments` as siblings,
        // not wrapped in a `generic_type`. Only inline object literals are
        // recoverable; `Component<Props>` (a type reference) cannot be resolved
        // without TypeChecker (documented tree-sitter limitation).
        const typeArgs = findChildOfType(clause, 'type_arguments');
        if (typeArgs?.children) {
          const firstArg = typeArgs.children[0];
          if (firstArg?.type === 'object_type') {
            props.push(...extractPropsFromTypeLiteral(firstArg, sourceCode));
          }
        }
      }
    }
  }

  return props;
}

// ---------------------------------------------------------------------------
// Component import extraction
// ---------------------------------------------------------------------------

/**
 * Extract component imports from an AST.
 *
 * @param astRoot - The root AST node to scan for imports.
 * @param sourceCode - The original source text for name extraction.
 * @returns The component imports found in the file.
 */
export function extractComponentImports(astRoot: ASTNode, sourceCode: string): ComponentImport[] {
  const imports: ComponentImport[] = [];

  const importNodes = findNodes(astRoot, n => n.type === 'import_statement');

  for (const imp of importNodes) {
    // Find module specifier (string child)
    const moduleNode = findChildOfType(imp, 'string');
    if (!moduleNode) continue;

    const rawSpecifier = getNodeText(moduleNode, sourceCode);
    const importPath = rawSpecifier.replace(/^["']|["']$/g, '');

    // A bare specifier is a package or a tsconfig alias (`@/components/ui/button`):
    // kept, marked, for a reader that can resolve it against the project.
    const bare = !importPath.startsWith('.') && !importPath.startsWith('/');

    const importClause = findChildOfType(imp, 'import_clause');
    if (!importClause) continue;

    // Default import (identifier child of import_clause)
    for (const child of importClause.children ?? []) {
      if (child.type === 'identifier') {
        const name = getNodeText(child, sourceCode);
        if (isComponentName(name)) {
          imports.push({ name, path: importPath, isDefault: true, imported: 'default', ...(bare ? { bare } : {}) });
        }
      }

      // Named imports
      if (child.type === 'named_imports') {
        for (const spec of child.children ?? []) {
          if (spec.type !== 'import_specifier') continue;
          // The last identifier in the specifier is the local name
          const identifiers = spec.children?.filter(c => c.type === 'identifier') ?? [];
          const localName = identifiers[identifiers.length - 1];
          if (localName) {
            const name = getNodeText(localName, sourceCode);
            // `{ Button as B }`: the module's name is the first identifier.
            const imported = getNodeText(identifiers[0], sourceCode);
            if (isComponentName(name)) {
              imports.push({ name, path: importPath, isDefault: false, ...(imported !== name ? { imported } : {}), ...(bare ? { bare } : {}) });
            }
          }
        }
      }
    }
  }

  return imports;
}

// ---------------------------------------------------------------------------
// Component type detection
// ---------------------------------------------------------------------------

/** `memo` / `forwardRef` when `callee` is that wrapper (`memo`, `React.memo`), else null. */
function wrapperName(callee: ASTNode | undefined, sourceCode: string): 'memo' | 'forwardRef' | null {
  if (!callee) return null;
  const text = getNodeText(callee, sourceCode);
  if (text === 'memo' || text === 'React.memo') return 'memo';
  if (text === 'forwardRef' || text === 'React.forwardRef') return 'forwardRef';
  return null;
}

/** The wrapper a component function is passed to directly (`memo(function Row…)`, `React.memo(() => …)`), or null. */
function wrappedBy(node: ASTNode, sourceCode: string): 'memo' | 'forwardRef' | null {
  const args = node.parent;
  if (args?.type !== 'arguments' || args.parent?.type !== 'call_expression') return null;
  return wrapperName(args.parent.children?.[0], sourceCode);
}

/**
 * The names a file passes to `memo` / `React.memo` by reference
 * (`export default memo(Row)`): those components are memo-wrapped although
 * their own declaration is a plain function.
 *
 * @param root - The file's syntax tree root.
 * @param sourceCode - The file's source.
 * @returns The wrapped component names.
 */
export function memoWrappedNames(root: ASTNode, sourceCode: string): Set<string> {
  const names = new Set<string>();
  walkEach(root, (node) => node.children, (node) => {
    if (node.type === 'call_expression' && wrapperName(node.children?.[0], sourceCode) === 'memo') {
      const first = findChildOfType(node, 'arguments')?.children?.find((c) => c.type !== '(' && c.type !== ',');
      if (first?.type === 'identifier') names.add(getNodeText(first, sourceCode));
      // `const Row = memo(RowInner)`: parents render `<Row>`, so the binding is memo too.
      const declarator = node.parent?.type === 'variable_declarator' ? node.parent : null;
      const binding = declarator?.children?.[0];
      if (binding?.type === 'identifier') names.add(getNodeText(binding, sourceCode));
    }
  });
  return names;
}

/**
 * Detect the specific type of component (functional, class, memo, forwardRef)
 *
 * @param node - The component node to classify.
 * @param sourceCode - The original source text for name extraction.
 * @returns The detected component type, or null when none matches.
 */
export function detectComponentType(node: ASTNode, sourceCode: string): ComponentMetadata['componentType'] | null {
  // A component function passed straight to memo / forwardRef is that kind.
  if ((node.type === 'arrow_function' || node.type === 'function_expression') && isFunctionalComponent(node)) {
    const wrapper = wrappedBy(node, sourceCode);
    if (wrapper) return wrapper;
  }
  // Check for call expression wrapping (memo, forwardRef)
  if (node.type === 'call_expression') {
    const callee = node.children?.[0];
    if (callee) {
      if (callee.type === 'identifier') {
        const name = getNodeText(callee, sourceCode);
        if (name === 'memo') return 'memo';
        if (name === 'forwardRef') return 'forwardRef';
      }

      if (callee.type === 'member_expression') {
        const parts = callee.children ?? [];
        if (parts.length >= 2) {
          const obj = parts[0];
          const prop = parts[parts.length - 1];
          if (obj.type === 'identifier' && getNodeText(obj, sourceCode) === 'React') {
            const propName = getNodeText(prop, sourceCode);
            if (propName === 'memo') return 'memo';
            if (propName === 'forwardRef') return 'forwardRef';
          }
        }
      }
    }
  }

  if (isClassComponent(node, sourceCode)) return 'class';
  if (isFunctionalComponent(node)) return 'functional';

  return null;
}

// ---------------------------------------------------------------------------
// Component name extraction
// ---------------------------------------------------------------------------

/**
 * Get component name from various declaration patterns
 *
 * @param node - The component node to derive a name from.
 * @param sourceCode - The original source text for name extraction.
 * @returns The component name, or 'AnonymousComponent' when unnamed.
 */
export function getComponentName(node: ASTNode, sourceCode: string): string {
  // Function declaration
  if (node.type === 'function_declaration') {
    const nameNode = findChildOfType(node, 'identifier');
    if (nameNode) return getNodeText(nameNode, sourceCode);
  }

  // Class declaration — tree-sitter-typescript names classes with a
  // `type_identifier`, not a plain `identifier`.
  if (node.type === 'class_declaration') {
    const nameNode = findChildOfType(node, 'identifier') ?? findChildOfType(node, 'type_identifier');
    if (nameNode) return getNodeText(nameNode, sourceCode);
  }

  // Variable declaration / lexical declaration
  if (node.type === 'lexical_declaration' || node.type === 'variable_declaration') {
    const declarator = findChildOfType(node, 'variable_declarator');
    if (declarator) {
      const nameNode = declarator.children?.find(c => c.type === 'identifier');
      if (nameNode) return getNodeText(nameNode, sourceCode);
    }
  }

  // Variable declarator (direct)
  if (node.type === 'variable_declarator') {
    const nameNode = node.children?.find(c => c.type === 'identifier');
    if (nameNode) return getNodeText(nameNode, sourceCode);
  }

  // For arrow functions: walk up through memo/forwardRef wrappers to find
  // the enclosing variable/function declaration name.  Without this, every
  // `const X = memo(() => <div/>)` produces 'AnonymousComponent', throwing
  // away 265 real components whose names live one level above the wrapper.
  if (node.type === 'arrow_function' || node.type === 'function_expression') {
    let parent: ASTNode | undefined = node.parent;

    // Walk through arguments → call_expression (e.g. memo/forwardRef wrapper)
    if (parent?.type === 'arguments') {
      parent = parent.parent;
    }
    if (parent?.type === 'call_expression') {
      parent = parent.parent;
    }

    // Parent is now the variable declarator (const X = ...) or the next
    // enclosing node.  If it's a declarator, grab its identifier.
    if (parent?.type === 'variable_declarator') {
      const nameNode = parent.children?.find((c) => c.type === 'identifier');
      if (nameNode) return getNodeText(nameNode, sourceCode);
    }

    // A named function expression (`memo(function Row() {…})`) names itself.
    const own = node.type === 'function_expression' ? findChildOfType(node, 'identifier') : null;
    return own ? getNodeText(own, sourceCode) : 'AnonymousComponent';
  }

  // For memo/forwardRef wrapped components, try to extract from the argument
  if (node.type === 'call_expression') {
    const args = findChildOfType(node, 'arguments');
    if (args?.children) {
      const firstArg = args.children[0];
      if (firstArg?.type === 'function_expression') {
        const nameNode = findChildOfType(firstArg, 'identifier');
        if (nameNode) return getNodeText(nameNode, sourceCode);
      }
      // Also handle arrow_function args: walk up from the call_expression
      // itself to find the enclosing variable declaration name.
      if (firstArg?.type === 'arrow_function') {
        let parent: ASTNode | undefined = node.parent;
        if (parent?.type === 'variable_declarator') {
          const nameNode = parent.children?.find((c) => c.type === 'identifier');
          if (nameNode) return getNodeText(nameNode, sourceCode);
        }
      }
    }
  }

  return 'AnonymousComponent';
}
