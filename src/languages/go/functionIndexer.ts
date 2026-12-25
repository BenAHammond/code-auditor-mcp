/**
 * Go's function indexer for the shared function index: every function and
 * method the adapter reads (Go code lives mostly in methods, so methods are
 * rows). Export state is Go's capitalisation, from the adapter. usedImports are
 * the imported package names a function references (`fmt` in `fmt.Println`).
 */

import type { FunctionIndexer } from '../vocabulary.js';
import type { FunctionIndexFact } from '../../facts/functionIndex.js';
import { buildGoImportMap } from './goResolution.js';
import { findNodeOfKindByLocation } from '../locationIndex.js';

/** Go's entry in its vocabulary's `functionIndex`: functions and methods, by the adapter. */
export const GO_FUNCTION_INDEXER: FunctionIndexer = {
  // Go calls resolve through package bindings, not a per-file import map.
  importMap: () => new Map(),
  importNames: (file) => new Set(buildGoImportMap(file.ast, file.adapter).keys()),
  rows: (file, rowFor) => {
    const { ast, adapter } = file;
    const out: FunctionIndexFact[] = [];
    for (const fn of adapter.extractFunctions(ast)) {
      const node = findNodeOfKindByLocation(ast.root, fn.location.start, (n) => adapter.isFunction(n));
      if (!node) continue;
      out.push(rowFor(node, fn.name, fn.isMethod ? 'method' : 'function', null, fn.isExported));
    }
    return out;
  },
};
