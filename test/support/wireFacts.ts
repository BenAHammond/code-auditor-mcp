/**
 * Test support: wire facts from source held in memory, read by each file's
 * language reader exactly as the `wire-schemas` producers do.
 */
import { parseFile } from '../../src/languages/adapterBridge.js';
import { readGoWireSchemas } from '../../src/languages/go/wireSchemas.js';
import { readTypeScriptWireSchemas } from '../../src/languages/typescript/wireSchemas.js';
import type { WireSchemaFact } from '../../src/facts/wireSchema.js';

/**
 * Parse each file and read its wire facts (`.go` by the Go reader, anything
 * else by the TypeScript reader). Languages and parsers must be initialized.
 * @param files Path → source.
 * @returns One fact per file, in the given order.
 */
export function wireFacts(files: Record<string, string>): WireSchemaFact[] {
  return Object.entries(files).map(([path, src]) => {
    const ast = parseFile(path, src);
    if (!ast) throw new Error(`no parse: ${path}`);
    return path.endsWith('.go') ? readGoWireSchemas(ast.root, path, src) : readTypeScriptWireSchemas(ast.root, path, src);
  });
}
