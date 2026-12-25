/** Trial-only fourth language: `.toy` files, parsed with the Lua grammar. */
import { TreeSitterLuaAdapter } from '../lua/LuaAdapter.js';
import { parseSyncWithGrammar } from '../tree-sitter/astFromParse.js';
import type { AST } from '../types.js';

/** The `.toy` adapter: Lua's readings under its own language id and extension. */
export class ToyAdapter extends TreeSitterLuaAdapter {
  override readonly name = 'toy' as never;
  override readonly fileExtensions = ['.toy'];
  override supportsFile(filePath: string): boolean { return filePath.endsWith('.toy'); }
  override parseSync(filePath: string, content: string): AST | null { return parseSyncWithGrammar('lua', filePath, content); }
}
