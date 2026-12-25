/**
 * Lua's `functions` index rows: one per function {@link collectLuaFunctions}
 * reads, under its qualified name (`Store.merge`, `Frame:OnShow`), with its
 * `---` doc as the documentation. Anonymous functions (callbacks) are rows too,
 * as `<anonymous>`, so `complexity:>N` search finds every function luacheck
 * measures. Each row carries its call edges and the file's `require`s
 * (`calls:` / `dep:`). The one Lua producer for both the audit's index write
 * and `index.sync`.
 */

import path from 'node:path';
import type { AST } from '../types.js';
import type { EnhancedFunctionMetadata } from '../../types.js';
import { getRawNode } from '../tree-sitter/rawNode.js';
import { collectLuaFunctions, luaDocTagRecord } from './luaSyntax.js';
import { readLuaModule, luaFunctionGraphMetadata } from './luaModules.js';

/**
 * Read one Lua file's functions as index rows.
 *
 * @param ast - The file's parsed Lua AST.
 * @param filePath - The file path the rows are keyed on.
 * @returns One row per function, anonymous ones included.
 */
export function luaFunctionRows(ast: AST, filePath: string): EnhancedFunctionMetadata[] {
  const root = getRawNode(ast.root);
  const module = readLuaModule(root);
  return collectLuaFunctions(root, { anonymous: true }).map((fn) => {
    const line = fn.location.start.line;
    const documented = fn.documentation !== null || fn.docTags.length > 0;
    return {
      name: fn.name,
      filePath,
      lineNumber: line,
      startLine: line,
      endLine: fn.location.end.line,
      language: 'lua',
      dependencies: [...new Set(module.requires.map((r) => r.specifier))],
      purpose: `Function ${fn.name} implementation`,
      context: `Located in ${path.basename(filePath)}`,
      body: fn.body,
      parameters: fn.parameters.map((name) => ({ name })),
      complexity: fn.complexity,
      ...(documented
        ? { jsDoc: { description: fn.documentation ?? '', ...(fn.docTags.length > 0 ? { tags: luaDocTagRecord(fn.docTags) } : {}) } }
        : {}),
      metadata: {
        entityType: 'function',
        kind: fn.isMethod ? 'method' : 'function',
        isExported: !fn.isLocal,
        isMethod: fn.isMethod,
        ...(fn.receiver ? { receiver: fn.receiver } : {}),
        complexity: fn.complexity,
        ...luaFunctionGraphMetadata(module, fn),
      },
    };
  });
}
