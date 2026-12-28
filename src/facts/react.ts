/**
 * Plain facts about React components: the serializable projection of what the component scanner reads.
 */

/**
 * One scanned React component, as the `react-component` producer projects it.
 * This is the object-literal (serializable) projection of `ComponentMetadata`
 * (types.ts), which is an `interface` and so cannot satisfy §4's `Serializable`
 * index-signature arm. The producer is the `scanParsedFile` half of
 * `componentScanner.scanFile` — the same tree-sitter walk the legacy react
 * visitor ran — projected onto plain data before the AST dies with the file.
 * The rules re-cast this shape back to `ComponentMetadata`/`ComponentScanResult`
 * (structurally identical) and run the existing `analyzeComponent` /
 * `checkCircularDependencies` / `checkErrorBoundaryUsage` / `checkRawElements`
 * detectors.
 */
export type ReactComponentScan = {
  filePath: string;
  components: ReactComponentMetadata[];
  imports: ReactComponentImport[];
  parseErrors?: string[];
  /** Names wrapped in or bound to `memo(…)` in this file, scanned as components or not. */
  memoNames?: string[];
};

/** The serializable projection of `ComponentMetadata` (the scanner's fields). */
export type ReactComponentMetadata = {
  name: string;
  filePath: string;
  lineNumber?: number;
  startLine?: number;
  endLine?: number;
  entityType: 'component';
  componentType: 'functional' | 'class' | 'memo' | 'forwardRef';
  dependencies: string[];
  purpose: string;
  context: string;
  isExported: boolean;
  body?: string;
  props?: ReactPropDefinition[];
  hooks?: ReactHookUsage[];
  jsxElements?: string[];
  jsxElementDetails?: ReactJsxElementDetail[];
  unkeyedListElements?: ReactUnkeyedListElement[];
  hasErrorBoundary?: boolean;
  complexity?: number;
};

/** The serializable projection of `ComponentImport`. */
export type ReactComponentImport = {
  name: string;
  path: string;
  isDefault: boolean;
  /** For a relative specifier: the files it could name, in the language's resolution order (`./Row.js` → `Row.js`, `Row.ts`, `Row.tsx`, …). */
  candidates?: string[];
  /** A bare specifier: a package, or a tsconfig alias only a reader with the project can resolve. */
  bare?: boolean;
  /** The module's name for it when the file names it otherwise: `default` for a default import, `Button` for `{ Button as B }`. */
  imported?: string;
};

/** The serializable projection of `PropDefinition`. */
export type ReactPropDefinition = {
  name: string;
  type?: string;
  required: boolean;
  hasDefault: boolean;
};

/** The serializable projection of `HookUsage`. */
export type ReactHookUsage = {
  name: string;
  line: number;
  customHook: boolean;
};

/** A JSX element an array-iterator callback returns (`xs.map(cb)`,
 *  `Array.from(xs, cb)`) with no `key` prop: eslint-plugin-react `jsx-key`. */
export type ReactUnkeyedListElement = {
  tagName: string;
  line: number;
  column: number;
  /** The iterator whose callback returns it: `.map()` or `Array.from()`. */
  iterator: string;
};

/** The serializable projection of `JsxElementDetail`. */
export type ReactJsxElementDetail = {
  tagName: string;
  line: number;
  attributes: ReactJsxAttributeDetail[];
};

/** The serializable projection of `JsxAttributeDetail`. */
export type ReactJsxAttributeDetail = {
  name: string;
  line: number;
  valueKind: 'string' | 'arrow' | 'function' | 'identifier' | 'other' | 'none';
  /** The text of a string value, unquoted. */
  value?: string;
};
