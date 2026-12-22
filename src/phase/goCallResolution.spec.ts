/** buildGoCallResolver: a Go call followed by declared types, not by name. */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { parseOne } from './runner.js';
import { fileProducerFor } from './producers.js';
import { buildGoCallResolver } from '../languages/go/callResolution.js';
import type { FunctionIndexFact } from '../facts/functionIndex.js';
import type { GoPackageBindingFact } from '../facts/packageBindings.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const MODULES = [{ dir: '/app', path: 'example.com/app' }];

/** Resolve `call` inside the function `from` (`file.go:Name`). With
 *  `unreadSignatures`, the interfaces' method signatures are dropped from the
 *  facts, as when the reader could not count them. */
async function resolve(
  sources: Record<string, string[]>,
  from: string,
  call: string,
  { unreadSignatures = false }: { unreadSignatures?: boolean } = {},
): Promise<string[]> {
  const functions: FunctionIndexFact[] = [];
  const bindings: GoPackageBindingFact[] = [];
  for (const [file, lines] of Object.entries(sources)) {
    const parsed = (await parseOne({ path: `/app/${file}`, content: lines.join('\n') }))!;
    functions.push(...(fileProducerFor('function-index', 'go')!.process(parsed) as FunctionIndexFact[]));
    bindings.push(...(fileProducerFor('go-package-bindings', 'go')!.process(parsed) as GoPackageBindingFact[]));
  }
  const [file, name] = from.split(':');
  const caller = functions.find((f) => f.file === `/app/${file}` && f.name === name)!;
  const read = unreadSignatures
    ? bindings.map((b) => ({ ...b, interfaces: b.interfaces.map(({ arity: _unread, ...iface }) => iface) }))
    : bindings;
  return buildGoCallResolver(functions, read, MODULES)(call, caller)
    .map((f) => `${f.file.slice('/app/'.length)}:${f.receiver ? `${f.receiver.type}.` : ''}${f.name}`)
    .sort();
}

const STORE_PKG = 'package store';
const APP = {
  'api/service.go': [
    'package api',
    'import "example.com/app/store"',
    'type Service struct { Store *store.Store; hooks []func() }',
    'func (s *Service) List() { s.load() }',
    'func (s *Service) load() {}',
    'func (s *Service) Relations() {}',
    'func (o *Other) load() {}',
    'type Other struct{}',
    'func helper() {}',
  ],
  'store/store.go': [
    STORE_PKG,
    'type Driver interface { Relations(); Close() }',
    'type Store struct { driver Driver }',
    'func New() {}',
    'func (s *Store) Relations() { s.driver.Relations() }',
  ],
  'store/sqlite/db.go': ['package sqlite', 'type DB struct{}', 'func (d *DB) Relations() {}', 'func (d *DB) Close() {}'],
  'store/pg/db.go': ['package pg', 'type DB struct{}', 'func (d *DB) Relations() {}', 'func (d *DB) Close() {}'],
  'cache/cache.go': ['package cache', 'type Cache struct{}', 'func (c *Cache) Relations() {}'],
};

describe('buildGoCallResolver', () => {
  it("follows the receiver to its own type's method, not a namesake on another type", async () => {
    expect(await resolve(APP, 'api/service.go:List', 's.load')).toEqual(['api/service.go:Service.load']);
  });

  it("follows a receiver field's declared type into its package, past a same-named method nearby", async () => {
    expect(await resolve(APP, 'api/service.go:List', 's.Store.Relations')).toEqual(['store/store.go:Store.Relations']);
  });

  it('reaches every type that implements the whole interface, and no type with only that method', async () => {
    expect(await resolve(APP, 'store/store.go:Relations', 's.driver.Relations')).toEqual([
      'store/pg/db.go:DB.Relations',
      'store/sqlite/db.go:DB.Relations',
    ]);
  });

  it("prefers an implementation in the interface's own package", async () => {
    const own = { ...APP, 'store/mem.go': [STORE_PKG, 'type mem struct{}', 'func (m *mem) Relations() {}', 'func (m *mem) Close() {}'] };
    expect(await resolve(own, 'store/store.go:Relations', 's.driver.Relations')).toEqual(['store/mem.go:mem.Relations']);
  });

  it('a same-named method with a different signature does not implement the interface', async () => {
    const tree = {
      'web/record.go': [
        'package web',
        'import ("context"; "net/http"; "example.com/app/model")',
        'type Recorder interface { Save(ctx context.Context, e model.Entry) (int64, error) }',
        'type Jobs struct { rec Recorder }',
        'func (j *Jobs) finish() { j.rec.Save(nil, model.Entry{}) }',
        'type Page struct{}',
        'func (p *Page) Save(w http.ResponseWriter, r *http.Request) {}',
      ],
      'model/entry.go': ['package model', 'type Entry struct{}'],
      'store/record.go': [
        'package store',
        'import ("context"; "example.com/app/model")',
        'type Records struct{}',
        'func (s *Records) Save(ctx context.Context, e model.Entry) (int64, error) { return 0, nil }',
      ],
    };
    expect(await resolve(tree, 'web/record.go:finish', 'j.rec.Save')).toEqual(['store/record.go:Records.Save']);
  });

  it('keeps every same-named method when the interface method\'s signature was not read', async () => {
    const tree = {
      'web/record.go': [
        'package web',
        'import ("context"; "net/http"; "example.com/app/model")',
        'type Recorder interface { Save(ctx context.Context, e model.Entry) (int64, error) }',
        'type Jobs struct { rec Recorder }',
        'func (j *Jobs) finish() { j.rec.Save(nil, model.Entry{}) }',
        'type Page struct{}',
        'func (p *Page) Save(w http.ResponseWriter, r *http.Request) {}',
      ],
      'model/entry.go': ['package model', 'type Entry struct{}'],
      'store/record.go': [
        'package store',
        'import ("context"; "example.com/app/model")',
        'type Records struct{}',
        'func (s *Records) Save(ctx context.Context, e model.Entry) (int64, error) { return 0, nil }',
      ],
    };
    // By name, as before signatures were read: the interface's own package is
    // searched first, so its same-named Page.Save is kept. With the signature
    // read, this same tree resolves to Records.Save (the test above).
    expect(await resolve(tree, 'web/record.go:finish', 'j.rec.Save', { unreadSignatures: true })).toEqual([
      'web/record.go:Page.Save',
    ]);
  });

  it('does not reach a type declared in a _test.go file, except from a test', async () => {
    const fake = {
      ...APP,
      'store/fake_test.go': [STORE_PKG, 'type fake struct{}', 'func (f *fake) Relations() {}', 'func (f *fake) Close() {}', 'func (s *Store) probe() {}'],
    };
    expect(await resolve(fake, 'store/store.go:Relations', 's.driver.Relations')).toEqual([
      'store/pg/db.go:DB.Relations',
      'store/sqlite/db.go:DB.Relations',
    ]);
    expect(await resolve(fake, 'store/fake_test.go:probe', 's.driver.Relations')).toEqual(['store/fake_test.go:fake.Relations']);
  });

  it('follows a package function through the import, and a bare call within the package', async () => {
    expect(await resolve(APP, 'api/service.go:List', 'store.New')).toEqual(['store/store.go:New']);
    expect(await resolve(APP, 'api/service.go:List', 'helper')).toEqual(['api/service.go:helper']);
  });

  it('follows an aliased import', async () => {
    const aliased = { ...APP, 'api/alias.go': ['package api', 'import st "example.com/app/store"', 'func Boot() { st.New() }'] };
    expect(await resolve(aliased, 'api/alias.go:Boot', 'st.New')).toEqual(['store/store.go:New']);
  });

  it('resolves nothing it cannot prove: a local, a call result, an unknown field, a slice field', async () => {
    for (const call of ['x.Relations', 's.Store.Conn().Relations', 's.missing.Relations', 's.hooks.Relations']) {
      expect(await resolve(APP, 'api/service.go:List', call), call).toEqual([]);
    }
  });

  it('does not guess the implementations of an interface that embeds an undeclared one', async () => {
    const embedded = { ...APP, 'store/store.go': APP['store/store.go'].map((l) => l.replace('Relations(); Close()', 'Relations(); io.Closer')) };
    expect(await resolve(embedded, 'store/store.go:Relations', 's.driver.Relations')).toEqual([]);
  });
});

describe('buildGoCallResolver: calls on typed parameters and locals', () => {
  const LOCALS = {
    'repo/repo.go': [
      'package repo',
      'import "database/sql"',
      'type timed struct{ db *sql.DB }',
      'func newTimed(db *sql.DB) *timed { return &timed{db: db} }',
      'func (t *timed) lookup(q string) {}',
      'type other struct{}',
      'func (o *other) lookup(q string) {}',
      'type Querier interface{ lookup(q string) }',
      'func newQuerier() Querier { return nil }',
      'type Repo struct{ db *sql.DB }',
      'func (r *Repo) Literal() { t := &timed{db: r.db}; t.lookup("x") }',
      'func (r *Repo) Built() { t := newTimed(r.db); t.lookup("x") }',
      'func (r *Repo) Declared() { var t timed; t.lookup("x") }',
      'func (r *Repo) Param(t *timed) { t.lookup("x") }',
      'func (r *Repo) Hidden() { q := newQuerier(); q.lookup("x") }',
      'func (r *Repo) Unknown() { t := pick(); t.lookup("x") }',
      'func (r *Repo) Both(ok bool) { t := &timed{}; if ok { t := &other{}; t.lookup("x") }; t.lookup("y") }',
      'func pick() interface{} { return nil }',
    ],
    'svc/svc.go': [
      'package svc',
      'import "example.com/app/repo"',
      'func Use() { r := &repo.Repo{}; r.Literal() }',
    ],
  };

  it('follows a local built from a composite literal to its type\'s method', async () => {
    expect(await resolve(LOCALS, 'repo/repo.go:Literal', 't.lookup')).toEqual(['repo/repo.go:timed.lookup']);
  });

  it("follows a local holding a constructor's result to the constructor's declared type", async () => {
    expect(await resolve(LOCALS, 'repo/repo.go:Built', 't.lookup')).toEqual(['repo/repo.go:timed.lookup']);
  });

  it('follows a declared var and a typed parameter', async () => {
    expect(await resolve(LOCALS, 'repo/repo.go:Declared', 't.lookup')).toEqual(['repo/repo.go:timed.lookup']);
    expect(await resolve(LOCALS, 'repo/repo.go:Param', 't.lookup')).toEqual(['repo/repo.go:timed.lookup']);
  });

  it('follows a local of a type from another package through the import', async () => {
    expect(await resolve(LOCALS, 'svc/svc.go:Use', 'r.Literal')).toEqual(['repo/repo.go:Repo.Literal']);
  });

  it('resolves nothing for a local whose type is an interface or unknown', async () => {
    expect(await resolve(LOCALS, 'repo/repo.go:Hidden', 'q.lookup')).toEqual([]);
    expect(await resolve(LOCALS, 'repo/repo.go:Unknown', 't.lookup')).toEqual([]);
  });

  it('resolves nothing for a name bound to two different types in one function', async () => {
    expect(await resolve(LOCALS, 'repo/repo.go:Both', 't.lookup')).toEqual([]);
  });
});
