/**
 * The `file-symbols` fact for Go: the same fact, through the same adapter-based
 * processor, that TypeScript uses. Every rule that reads `file-symbols`
 * (function-length, method-complexity, parameter-count, class-size, the
 * documentation rules, ...) reads Go through this.
 */
import path from 'node:path';
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { parseOne } from './parseFile.js';
import { fileProducerFor } from './producers.js';
import { oracleShortfall } from './oracles.js';
import type { ParsedFile } from './types.js';
import type { FileClassSymbol, FileFunctionSymbol, FileInterfaceSymbol, FileSymbols } from '../facts/symbols.js';

const STORE = `package store

// Store keeps items.
type Store struct {
	items []string
	Limit int
}

// Reader reads one item.
type Reader interface {
	Read(id string) (string, error)
	Close() error
}

// Save stores an item.
func (s *Store) Save(item string) error {
	if item == "" {
		panic("empty item")
	}
	s.items = append(s.items, item)
	return nil
}

func (s *Store) reset() { s.items = nil }

// New makes a Store.
func New(limit int) *Store {
	each := func(f func()) { f() }
	each(func() {})
	return &Store{Limit: limit}
}

func helper(a, b int, c string) int {
	if a > b {
		return a
	}
	return b
}
`;

// The struct lives in store.go; these methods are declared in another file.
const ELSEWHERE = `package store

// Count reports how many items are stored.
func (s *Store) Count() int { return len(s.items) }
`;

let store: ParsedFile;
let elsewhere: ParsedFile;
const producer = () => fileProducerFor('file-symbols', 'go')!;
const symbolsOf = (file: ParsedFile): FileSymbols[] => producer().process(file) as FileSymbols[];

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  store = (await parseOne({ path: '/proj/store/store.go', content: STORE }))!;
  elsewhere = (await parseOne({ path: '/proj/store/count.go', content: ELSEWHERE }))!;
});

describe('file-symbols for Go', () => {
  it('has a Go producer', () => {
    expect(producer()).toBeDefined();
  });

  it('reads functions with their size, complexity, parameters, export state and doc comment', () => {
    const fns = symbolsOf(store).filter((s): s is FileFunctionSymbol => s.kind === 'function');
    const helper = fns.find((f) => f.name === 'helper')!;
    expect(helper.parameterCount).toBe(3);
    expect(helper.parameterNames).toEqual(['a', 'b', 'c']);
    expect(helper.lineCount).toBe(6);
    expect(helper.complexity).toBeGreaterThan(1);
    expect(helper.isExported).toBe(false);
    expect(helper.jsDoc).toBeNull();
    const make = fns.find((f) => f.name === 'New')!;
    expect(make.isExported).toBe(true);
    expect(make.jsDoc).toContain('New makes a Store.');
    // Closures are not symbols in Go.
    expect(fns.map((f) => f.name).sort()).toEqual(['New', 'helper']);
  });

  it('reads a struct as a class symbol carrying its same-file methods', () => {
    const cls = symbolsOf(store).find((s): s is FileClassSymbol => s.kind === 'class')!;
    expect(cls.name).toBe('Store');
    expect(cls.jsDoc).toContain('Store keeps items.');
    expect(cls.methods.map((m) => m.name).sort()).toEqual(['Save', 'reset']);
    const save = cls.methods.find((m) => m.name === 'Save')!;
    expect(save.throws).toBe(true); // panic(...)
    expect(save.isNonPublic).toBe(false);
    expect(cls.methods.find((m) => m.name === 'reset')!.isNonPublic).toBe(true);
  });

  it('reads an interface type with its method members', () => {
    const iface = symbolsOf(store).find((s): s is FileInterfaceSymbol => s.kind === 'interface')!;
    expect(iface.name).toBe('Reader');
    expect(iface.memberCount).toBe(2);
    expect(iface.hasMethodMembers).toBe(true);
  });

  it('keeps a method whose struct is declared in another file, as a function carrying its className', () => {
    const syms = symbolsOf(elsewhere);
    expect(syms).toHaveLength(1);
    const count = syms[0] as FileFunctionSymbol;
    expect(count.kind).toBe('function');
    expect(count.name).toBe('Count');
    expect(count.className).toBe('*Store');
    expect(count.jsDoc).toContain('Count reports');
  });

  it('records where a method declared apart attaches, on the method and on the type', () => {
    const count = symbolsOf(elsewhere)[0] as FileFunctionSymbol;
    const cls = symbolsOf(store).find((s): s is FileClassSymbol => s.kind === 'class')!;
    expect(count.owner).toEqual({ name: 'Store', exported: true, scope: cls.methodScope });
    expect(cls.methodScope).toBe(path.dirname(cls.file));
  });

  it('meets its completeness oracle (no shortfall on either file)', () => {
    for (const file of [store, elsewhere]) {
      expect(oracleShortfall(producer().oracle as never, file, symbolsOf(file), producer().id)).toBeNull();
    }
  });
});
