/**
 * The Go adapter's symbol reading: functions, methods, structs and interfaces.
 *
 * tree-sitter-go emits a method as `method_declaration`, not
 * `function_declaration`. Until this spec existed the adapter only knew the
 * latter, so every Go method was invisible to everything built on the adapter
 * (file symbols, struct method counts, documentation, the dependency graph).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../index.js';
import { TreeSitterGoAdapter } from './GoAdapter.js';
import { baseTypeName } from '../typeName.js';
import type { AST } from '../types.js';

const adapter = new TreeSitterGoAdapter();
const parse = (src: string): Promise<AST> => adapter.parse('x.go', src);

const SOURCE = `package store

// Store keeps items.
type Store struct {
	items []string
	Limit int
}

// Box is generic.
type Box[T any] struct{ v T }

// Reader reads.
type Reader interface {
	Read(id string) (string, error)
}

// Save stores an item.
func (s *Store) Save(item string) error {
	if len(s.items) >= s.Limit {
		return nil
	}
	s.items = append(s.items, item)
	return nil
}

func (s Store) count() int { return len(s.items) }

func (b *Box[T]) Get() T { return b.v }

// New makes a Store.
func New(limit int) *Store { return &Store{Limit: limit} }
`;

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('Go adapter: functions and methods', () => {
  it('reads methods (method_declaration) as well as functions', async () => {
    const fns = adapter.extractFunctions(await parse(SOURCE));
    expect(fns.map((f) => [f.name, f.isMethod]).sort()).toEqual([
      ['Get', true],
      ['New', false],
      ['Save', true],
      ['count', true],
    ]);
  });

  it('gives a method its receiver type, parameters, export state and doc comment', async () => {
    const save = adapter.extractFunctions(await parse(SOURCE)).find((f) => f.name === 'Save')!;
    expect(save.className).toBe('*Store');
    expect(save.parameters.map((p) => p.name)).toEqual(['item']);
    expect(save.returnType).toBe('error');
    expect(save.isExported).toBe(true);
    expect(save.jsDoc).toContain('Save stores an item.');
  });

  it('attaches value-, pointer- and generic-receiver methods to their struct', async () => {
    const classes = adapter.extractClasses(await parse(SOURCE));
    const methodsOf = (name: string) => classes.find((c) => c.name === name)!.methods.map((m) => m.name).sort();
    expect(methodsOf('Store')).toEqual(['Save', 'count']);
    expect(methodsOf('Box')).toEqual(['Get']);
  });

  it('treats a method node as a function and a method', async () => {
    const ast = await parse(SOURCE);
    const nodes: string[] = [];
    const visit = (n: { type: string; children?: unknown[] }): void => {
      if (adapter.isFunction(n as never)) nodes.push(`${n.type}:${adapter.isMethod?.(n as never) ? 'method' : 'func'}`);
      for (const c of (n.children ?? []) as never[]) visit(c);
    };
    visit(ast.root as never);
    expect(nodes.sort()).toEqual([
      'function_declaration:func',
      'method_declaration:method',
      'method_declaration:method',
      'method_declaration:method',
    ]);
  });
});

describe('Go adapter: parameters', () => {
  it.each([
    ['func f(a, b int, c string) {}', ['a', 'b', 'c'], ['int', 'int', 'string']],
    ['func f(format string, args ...any) {}', ['format', 'args'], ['string', '...any']],
    ['func f(int, string) {}', ['int', 'string'], ['int', 'string']],
    ['func f() {}', [], []],
  ])('%s', async (src, names, types) => {
    const [fn] = adapter.extractFunctions(await parse(`package p\n${src}\n`));
    expect(fn.parameters.map((p) => p.name)).toEqual(names);
    expect(fn.parameters.map((p) => p.type)).toEqual(types);
  });
});

describe('baseTypeName', () => {
  it.each([
    ['Store', 'Store'],
    ['*Store', 'Store'],
    ['Box[T]', 'Box'],
    ['*Box[K, V]', 'Box'],
    ['Map<K, V>', 'Map'],
  ])('%s → %s', (receiver, name) => {
    expect(baseTypeName(receiver)).toBe(name);
  });
});

describe('Go adapter: doc comments (go/doc: the group directly above)', () => {
  it('takes only the adjacent comment group, never a trailing comment or one across a blank line', async () => {
    const ast = await parse(`package p

func A() int { return 1 } // trailing note on A

func B() int { return 2 }

// detached, then a blank line

func C() int { return 3 }

// D does a thing.
// Second line.
func D() int { return 4 }
`);
    const docs = Object.fromEntries(adapter.extractFunctions(ast).map((f) => [f.name, f.jsDoc ?? null]));
    expect(docs.B).toBeNull();
    expect(docs.C).toBeNull();
    expect(docs.D).toContain('D does a thing.');
    expect(docs.D).toContain('Second line.');
  });
});
