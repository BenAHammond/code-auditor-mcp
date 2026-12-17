/**
 * luaTableFragments: the Lua table constructors dry/similar-expression reads.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../index.js';
import { TreeSitterLuaAdapter } from './LuaAdapter.js';
import { luaTableFragments } from './luaClones.js';

const adapter = new TreeSitterLuaAdapter();

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

async function fragments(src: string) {
  return luaTableFragments(await adapter.parse('t.lua', src)).map((f) => [f.target, f.names]);
}

describe('luaTableFragments', () => {
  it('reads keyed fields, a bracketed string key as its content, and skips positional fields', async () => {
    expect(await fragments('local opts = { a = 1, ["b"] = 2, 3, c = {} }\n')).toEqual([['opts', ['a', 'b', 'c']]]);
  });

  it('takes the target of a field or method-owner assignment', async () => {
    expect(await fragments('M.defaults = { x = 1 }\nself.cfg = { y = 2 }\n')).toEqual([
      ['M.defaults', ['x']],
      ['self.cfg', ['y']],
    ]);
  });

  it('skips a multi-target assignment and a table that is not the whole value', async () => {
    expect(await fragments('a, b = { x = 1 }, { y = 2 }\nlocal c = f({ z = 1 })\n')).toEqual([]);
  });

  it('reads a nested constructor assigned on its own line', async () => {
    expect(await fragments('local function f()\n  local inner = { p = 1, q = 2 }\n  return inner\nend\n')).toEqual([
      ['inner', ['p', 'q']],
    ]);
  });
});
