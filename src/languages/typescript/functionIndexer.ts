/** TypeScript/JavaScript's function indexer for the shared function index. */
import type { FunctionIndexer } from '../vocabulary.js';
import { buildImportMap, getImportsDetailed } from './importMap.js';
import { tsFunctionIndex, tsRenderedComponents } from './functionIndexWalk.js';

/** Functions, arrows, methods and React components, by the language's walk. */
export const TS_FUNCTION_INDEXER: FunctionIndexer = {
  importMap: (file) => buildImportMap(file.ast.root, file.source),
  importNames: (file) => new Set(getImportsDetailed(file.ast.root, file.source).map((imp) => imp.localName)),
  rows: (file, rowFor, importMap) => tsFunctionIndex(file, rowFor, [...importMap.values()].some((v) => v.modulePath === 'react')),
  // A rendered component is used, not called: `render(<Price n={2} />)` reaches
  // `Price` the way `priceOf(2)` reaches `priceOf`.
  testFileCalls: (file) => tsRenderedComponents(file.ast.root, file.source),
};
