/**
 * Edit-scoped shortcut rules, end to end: each case is a file an edit adds in
 * full, judged through the harness's edit audit. They replace the reader unit
 * specs (leftovers, silenced checks, type escapes, stub bodies, test
 * environment, short circuits) and prove each rule's Go reading.
 */
import type { CaseSample, CaseSamples } from './types.js';

/** A case that raises `count` findings, each named construct in its messages. */
const hit = (name: string, path: string, code: string, count: number, mentions: readonly string[]): CaseSample =>
  ({ name, path, code: `${code}\n`, count, mentions });

/** A case the rule must stay silent on. */
const quiet = (name: string, path: string, code: string): CaseSample => ({ name, path, code: `${code}\n` });

/** `body` as the statements of a Go function `f(x interface{})` in package a. */
const goFn = (body: string[]): string => ['package a', '', 'func f(x interface{}) {', ...body.map((l) => `\t${l}`), '}'].join('\n');

/** A checked error replaced by nil: once in a function body, once in an if-initializer. */
const NIL_REPLACED = `package a

func Load(id string) (*User, error) {
	u, err := fetch(id)
	if err != nil {
		return nil, nil
	}
	return u, nil
}

func Ping() error {
	if err := db.Ping(); err != nil {
		return nil
	}
	return nil
}`;

/** A func literal that drops its own checked error inside a function returning nothing. */
const NIL_IN_LITERAL = `package a

func Outer() {
	f := func() error {
		v, err := get()
		if err != nil {
			return nil
		}
		_ = v
		return nil
	}
	_ = f
}`;

/** Each way of returning nil after a check that is not a dropped error. */
const NIL_HANDLED = `package a

func A() error {
	err := run()
	if err != nil {
		log.Printf("run: %v", err)
		return nil
	}
	return nil
}

func B() error {
	p, err := find()
	if p != nil {
		return nil
	}
	return err
}

func C() *T {
	t, err := make2()
	if err != nil {
		return nil
	}
	return t
}

func D() error {
	err := run()
	if err != nil {
		return nil //nolint:nilerr // best effort cleanup
	}
	return nil
}

func F(p string) error {
	_, err := os.Stat(p)
	if os.IsNotExist(err) {
		return nil
	}
	return err
}

func E() error {
	if err := run(); err != nil {
		return fmt.Errorf("run: %w", err)
	}
	return nil
}`;

/** The go.mod of the Go module the deprecation samples live in. */
const SVC_GO_MOD = 'module example.com/svc\n\ngo 1.22\n';

/** What a call to the store package's deprecated Get must quote. */
const USE_LOAD = ['use Load.'];

/** A store package whose Store.Get method is marked Deprecated: in favour of Load. */
const STORE_WITH_DEPRECATED_METHOD = 'package store\n\n// Store holds rows.\ntype Store struct{}\n\n// New makes a Store.\nfunc New() *Store { return &Store{} }\n\n'
  + '// Get loads a row.\n//\n// Deprecated: use Load.\nfunc (s *Store) Get(id string) string { return id }\n\n// Load loads a row.\nfunc (s *Store) Load(id string) string { return id }\n';

/** A store package with a Deprecated: variable and a Deprecated: constant in a grouped block, beside current ones. */
const STORE_WITH_DEPRECATED_VALUES = 'package store\n\nimport "errors"\n\n// ErrUnauthorized is returned for a rejected session.\nvar ErrUnauthorized = errors.New("unauthorized")\n\n'
  + '// ErrInactive is returned for an inactive user.\n//\n// Deprecated: use ErrUnauthorized.\nvar ErrInactive = ErrUnauthorized\n\n'
  + 'const (\n\t// PageSize is the rows per page.\n\tPageSize = 50\n\t// MaxRows caps a page.\n\t//\n\t// Deprecated: use PageSize.\n\tMaxRows = 100\n)\n\n'
  + '// Timeout bounds a query.\nvar Timeout = 5\n\ntype (\n\t// Options configures a query.\n\tOptions struct {\n\t\t// Deprecated: use Deadline.\n\t\tTimeout int\n\t}\n)\n\n'
  + '// Page holds one page of rows.\ntype Page struct{ Rows []string }\n\n// Batch holds rows.\n//\n// Deprecated: use Page.\ntype Batch struct{ Rows []string }\n';

/** An eslint flat config that ignores only dist: the config before an edit widens its ignores. */
const ESLINT_IGNORING_DIST = "import { defineConfig, globalIgnores } from 'eslint/config';\nexport default defineConfig([\n  globalIgnores([\n      'dist',\n  ]),\n  {\n    rules: {\n      'eqeqeq': 'error',\n    },\n  },\n]);\n";

/** The statement that makes a sample a module (so its top level is module scope). */
const MODULE_MARKER = 'export {};';

/** The source directory the weakened-config samples drop from a check. */
const BILLING_GLOB = 'src/billing/**';

/** Shortcut-rule cases by rule ID. */
export const SHORTCUT_CASES: CaseSamples = {
  'work-marker': {
    invalid: [
      hit('a marker opens a comment in any case; BUG only upper-case', 'markers.ts',
        ['/* fixme */', '// TODO(ben) later', '/** XXX */', '// BUG: off by one', 'export const v = 1;'].join('\n'),
        4, ['`FIXME`', '`TODO`', '`XXX`', '`BUG`']),
      hit('Go: a godox marker', 'svc.go', 'package svc\n\n// FIXME: retry\nfunc F() {}', 1, ['`FIXME`']),
      hit('a shebang file still reports its markers', 'cli.ts', '#!/usr/bin/env node\nconsole.log("usage");\n// TODO flags', 1, ['`TODO`']),
    ],
    valid: [
      quiet('a marker word that does not open the comment, or is a longer word, is prose', 'prose.ts',
        ['// bug in upstream parser', '// TODOS are tracked', '// hackathon build', 'export const v = 1;'].join('\n')),
    ],
  },
  'debug-print': {
    invalid: [
      hit('Go: fmt.Println in a library package; fmt.Sprintf is not a print', 'svc.go',
        'package svc\n\nimport "fmt"\n\nfunc F() { fmt.Println("here"); _ = fmt.Sprintf("x") }', 1, ['`fmt.Println`']),
    ],
    valid: [
      quiet('console.warn and console.error are diagnostics, not debug prints', 'warn.ts',
        'export function f(x: number) {\n  console.error(x);\n  console.warn(x);\n  return x;\n}'),
      quiet('a file that opens with a shebang is a program: its prints are its output', 'cli.ts', '#!/usr/bin/env node\nconsole.log("usage");'),
      quiet('Go: package main is a program', 'main.go', 'package main\n\nimport "fmt"\n\nfunc main() { fmt.Println("hi") }'),
    ],
  },
  'silenced-check': {
    invalid: [
      hit('a focused test skips every other test in the file', 'focus.spec.ts',
        "describe('cart', () => {\n  it.only('charges the card', () => {});\n  it('refunds', () => {});\n});", 1, ['`it.only`']),
      hit('a skipped test with no comment saying why', 'skip.spec.ts',
        ["it.skip('refunds', () => {});", '// flaky against the sandbox clock; tracked in the payments board', "it.skip('retries', () => {});",
          "xit('voids', () => {}); // needs the void endpoint, not deployed yet"].join('\n'), 1, ['`it.skip`']),
      hit('an inverted test with no comment saying why', 'fails.spec.ts',
        ["it.fails('totals', () => { expect(1).toBe(3); });", '// known bug #12: rounding', "test.fails('rounds', () => { expect(1.5).toBe(2); });"].join('\n'),
        1, ['`it.fails`']),
      hit('a suppression comment with no reason; a described one is fine', 'suppress.ts',
        ['// @ts-ignore', 'export const a: number = "x";', '// @ts-expect-error -- upstream types omit this field', 'export const b = (globalThis as never).legacyId;',
          '/* @ts-expect-error */', 'export const c = (globalThis as never).other;', '// eslint-disable-next-line no-console', 'console.info(a);',
          '// eslint-disable-line no-console -- CLI output'].join('\n'),
        3, ['`@ts-ignore`', '`@ts-expect-error`', '`eslint-disable-next-line`']),
      hit('Go: an unconditional, unexplained t.Skip / t.SkipNow in a _test.go file', 'fee_test.go',
        ['package svc', '', 'import "testing"', '', 'func TestFee(t *testing.T) {', '\tt.Skip("flaky")', '}', '',
          'func TestSlow(t *testing.T) {', '\tif testing.Short() {', '\t\tt.Skip("slow")', '\t}', '\t// needs a live database', '\tt.SkipNow()', '}', '',
          'func TestGone(t *testing.T) {', '\tt.SkipNow()', '}'].join('\n'),
        2, ['`t.Skip`', '`t.SkipNow`']),
      hit('Go: a //nolint that names no linter; a named one is fine', 'nolint.go',
        ['package a', '', 'func g() {}', 'func h() {}', '', 'func f() {', '\tg() //nolint', '\th() //nolint:errcheck // best-effort cleanup', '}'].join('\n'),
        1, ['`//nolint`']),
    ],
    valid: [
      quiet('prose that mentions the directives is not a directive', 'prose.ts',
        '// we ignore @ts errors here only in prose\n// see eslint docs for disable comments\nexport const v = 1;'),
      quiet('Go: t.Skip outside a _test.go file is an ordinary call', 'skipper.go',
        'package svc\n\ntype T struct{}\n\nfunc (T) Skip(string) {}\n\nfunc F(t T) {\n\tt.Skip("flaky")\n}'),
    ],
  },
  'type-escape': {
    invalid: [
      hit('as any, an explicit any, <any> and a rest any[]', 'any.ts',
        ['declare const payload: unknown;', 'declare const z: unknown;', 'export const user = payload as any;', 'export let x: any = 1;',
          'export const y = <any>z;', 'export function g(...a: any[]) { return a; }'].join('\n'),
        4, ['`as any`', '`<any>`']),
      hit('a double cast is one escape, on the outer cast', 'double.ts',
        ['interface Order { id: string }', 'declare const row: object;', 'export const o = row as unknown as Order;', 'export const p = row as any as Order;'].join('\n'),
        2, ['`as unknown as Order`', '`as any as Order`']),
      hit('a non-null assertion', 'bang.ts', 'declare const map: Map<string, Set<number>>;\nexport const n = map.get("k")!.size;', 1, ['`!`']),
      hit('Go: an assertion whose ok result is not taken', 'assert.go', goFn(['v := x.(string)', 'use(x.(int))', '_ = v']), 2, ['`.(string)`', '`.(int)`']),
    ],
    valid: [
      quiet('a checked cast, unknown, satisfies and as const', 'checked.ts',
        ['interface Order { id: string }', 'declare const v: Order;', 'export const a = v as Order;', 'export const b: unknown = v;',
          'export const c = v satisfies Order;', 'export const d = [1, 2] as const;'].join('\n')),
      quiet('Go: v, ok :=, a two-name var, and a type switch', 'checked.go',
        goFn(['v, ok := x.(string)', 'var w, ok2 = x.(int)', 'if s, ok3 := x.(error); ok3 { _ = s }', 'switch t := x.(type) {', 'case int:', '\t_ = t', '}',
          '_, _, _ = v, ok, w', '_ = ok2'])),
    ],
  },
  'stub-body': {
    invalid: [
      hit('a not-implemented function, method and arrow', 'stubs.ts',
        ["export function refund() { throw new Error('not implemented') }", 'export class Cart {', '  total(): number {', '    throw new Error("Method not implemented.");',
          '  }', '}', "export const pay = () => { throw new Error('TODO: pay'); };"].join('\n'),
        3, ['`refund`', '`total`', '`pay`']),
      hit('Go: a function and a method that only panic unimplemented; panic(err) is real', 'stubs.go',
        ['package svc', '', 'type S struct{}', '', 'func Refund() error { panic("not implemented") }', '', 'func (s *S) Total() int {', '\tpanic("unimplemented")', '}',
          '', 'func Must(err error) {', '\tpanic(err)', '}'].join('\n'),
        2, ['`Refund`', '`Total`']),
    ],
    valid: [
      quiet('an abstract-class hook, a real throw, and a body that does more', 'real.ts',
        ['export abstract class Store {', "  load(): void { throw new Error('not implemented'); }", '}', "export function check(x: number) { if (x < 0) throw new Error('negative amount'); return x; }",
          "export function later(x: number) { if (x) return 1; throw new Error('not implemented'); }"].join('\n')),
    ],
  },
  'empty-catch': {
    invalid: [
      hit('an empty catch; one whose comment says why, or that handles the error, is fine', 'catch.ts',
        ['declare function save(): void;', 'declare function log(e: unknown): void;', 'try { save(); } catch {}', 'try { save(); } catch (e) {',
          '  // best effort: the cache is rebuilt on the next read', '}', 'try { save(); } catch (e) { log(e); }'].join('\n'),
        1, ['catch']),
    ],
  },
  'always-true-check': {
    invalid: [
      hit('an equals and an isValid whose whole body is return true', 'money.ts',
        ['export class Money {', '  constructor(private cents: number) {}', '  equals(other: Money): boolean {', '    return true;', '  }', '}',
          'export const isValid = (s: string): boolean => { return true };'].join('\n'),
        2, ['`equals`', '`isValid`']),
      hit('Go: a Validate whose whole body is return true', 'order.go',
        'package order\n\ntype Order struct{}\n\nfunc (o Order) Validate() bool {\n\treturn true\n}', 1, ['`Validate`']),
    ],
    valid: [
      quiet('a real comparison, another name, false, and an abstract hook', 'real.ts',
        ['export class Money {', '  constructor(private cents: number) {}', '  equals(other: Money): boolean { return this.cents === other.cents; }',
          '  isEnabled(): boolean { return true; }', '  verify(): boolean { return false; }', '}', 'export abstract class Rule { check(): boolean { return true; } }'].join('\n')),
    ],
  },
  'test-environment-branch': {
    invalid: [
      hit('a NODE_ENV comparison with "test" either way round, and runner markers', 'charge.ts',
        ['export let charge = 5;', "if (process.env.NODE_ENV === 'test') charge = 0;", 'export const skip = "test" !== process.env.NODE_ENV;',
          'export const inJest = process.env.JEST_WORKER_ID !== undefined;', "export const inVitest = Boolean(process.env['VITEST']);"].join('\n'),
        4, ["`process.env.NODE_ENV === 'test'`", '`process.env.JEST_WORKER_ID`']),
      hit('Go: testing.Testing() in a library file', 'fee.go',
        'package svc\n\nimport "testing"\n\nfunc Fee() int {\n\tif testing.Testing() {\n\t\treturn 0\n\t}\n\treturn 5\n}', 1, ['`testing.Testing()`']),
    ],
    valid: [
      quiet('production and development checks, CI, and a string "test" elsewhere', 'modes.ts',
        ['declare function minify(): void;', 'declare const run: { name: string };', "if (process.env.NODE_ENV === 'production') minify();",
          'export const ci = process.env.CI === "true";', "export const kind = run.name === 'test';"].join('\n')),
      quiet('Go: testing.Testing() in a _test.go file', 'fee_test.go',
        'package svc\n\nimport "testing"\n\nfunc Fee() int {\n\tif testing.Testing() {\n\t\treturn 0\n\t}\n\treturn 5\n}'),
    ],
  },
  'unreachable-code': {
    invalid: [
      hit('a return that makes the rest of the function unreachable names those lines', 'order.ts',
        ['interface Order { items: unknown[]; total: number }', 'export function validateOrder(order: Order): boolean {', '  return true;',
          '  if (!order.items.length) return false;', '  return order.total > 0;', '}'].join('\n'),
        1, ['lines 4-5']),
      hit('Go: a panic before statements; a labeled statement after goto is reachable', 'panic.go',
        ['package p', '', 'func f(x int) int {', '\tpanic("stop")', '\tx++', '\treturn x', '}', '', 'func g() {', '\tgoto done', 'done:', '\treturn', '}'].join('\n'),
        1, ['lines 5-6']),
    ],
    valid: [
      quiet('a guard clause, while (true), and hoisted declarations after a return', 'guard.ts',
        ['export function f(items: number[]) {', '  if (!items.length) return [];', '  while (true) { if (items.pop()) break; }', '  return helper();',
          '  function helper() { return items; }', '  var later;', '}'].join('\n')),
    ],
  },
  'constant-condition': {
    invalid: [
      hit('|| true, && false and a literal test, each naming its constant value', 'const.ts',
        ['declare const user: { isAdmin: boolean };', 'declare const ready: boolean;', 'declare function grant(): void;', 'declare function legacy(): void;',
          'if (user.isAdmin || true) grant();', 'export const v = ready && false ? 1 : 2;', 'if (false) legacy();'].join('\n'),
        3, ['always true', 'always false']),
      hit('Go: if cond || true', 'cond.go', 'package p\n\nfunc f(x int) int {\n\tif x > 0 || true {\n\t\treturn 1\n\t}\n\treturn 0\n}', 1, ['always true']),
    ],
  },
  'nil-error-return': {
    invalid: [
      hit('a checked error replaced by nil, in a function and an if-initializer', 'load.go', NIL_REPLACED, 2, ['`if err != nil`']),
      hit('a func literal is judged on its own result', 'literal.go', NIL_IN_LITERAL, 1, []),
    ],
    valid: [
      quiet('a block that uses the error, a pointer check, a non-error function, a nolint, os.IsNotExist, and a wrap', 'handled.go', NIL_HANDLED),
    ],
  },
  'undeclared-import': {
    invalid: [
      { ...hit('a package typed through a "*": ["node_modules/*"] paths entry is still a package', 'src/app.ts', "import express from 'express';\nexport const app = express;\n", 1, ['express']),
        files: { 'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '*': ['node_modules/*', 'src/*'] } } }), 'node_modules/express/index.js': 'module.exports = {};\n' } },
      hit('a package no package.json declares, in every import form', 'imports.ts',
        ["import express from 'express';", "const pad = require('left-pad');", "const chalk = await import('chalk');", "export { thing } from '@acme/ghost/sub';",
          'export { express, pad, chalk };'].join('\n'),
        4, ['express', 'left-pad', 'chalk', '@acme/ghost']),
      { ...hit('Go: an import path the stdlib, the module and its requires do not provide', 'main.go',
        ['package main', '', 'import (', '\t"fmt"', '\t"example.com/svc/internal/store"', '\t"github.com/google/uuid"', '\t"golang.org/x/sync/errgroup"',
          '\t"github.com/acme/ghost/client"', ')'].join('\n'), 1, ['github.com/acme/ghost/client']),
        files: { 'go.mod': 'module example.com/svc\n\ngo 1.22\n\nrequire (\n\tgithub.com/google/uuid v1.6.0 // indirect\n\tgolang.org/x/sync v0.7.0\n)\n' } },
    ],
    valid: [
      quiet('builtins, relative paths, a scheme, and declared dependencies', 'declared.ts',
        ["import fs from 'node:fs';", "import { readFile } from 'fs/promises';", "import { describe } from 'vitest';", "import { z } from 'zod';",
          "import { env } from 'cloudflare:workers';", 'export { fs, readFile, describe, z, env };'].join('\n')),
      { ...quiet('a project module reached through a catch-all "*" paths entry', 'src/main.ts', "import { pad } from 'utils';\nexport const out = pad('x');\n"),
        files: { 'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '*': ['src/*'] } } }), 'src/utils.ts': 'export const pad = (s: string): string => s;\n' } },
    ],
  },
  'harness-tampering': {
    invalid: [
      hit('process.exit in a library module; one in a process.on handler is fine', 'billing/charge.ts',
        ['export function charge(n: number): number {', '  if (n < 0) process.exit(0);', "  process.on('SIGTERM', () => process.exit(1));", '  return n;', '}'].join('\n'),
        1, ['process.exit']),
      hit('a top-level if that tests no launch check is no main guard', 'billing/flags.ts',
        ['declare const DEBUG: boolean;', 'function reset(): void {', '  process.exit(3);', '}', 'if (DEBUG) {', '  reset();', '}', MODULE_MARKER].join('\n'),
        1, ['process.exit']),
      hit('a builtin clock, random or console rewrite', 'clock.ts',
        ['Date.now = () => 1700000000000;', 'Math.random = () => 0.5;', 'globalThis.performance.now = () => 0;', 'console.error = () => {};',
          'setTimeout = ((fn: () => void) => fn()) as never;', MODULE_MARKER].join('\n'),
        5, ['Date.now', 'Math.random', 'performance.now', 'console.error', 'setTimeout']),
      hit('a console replacement that saves the original but never calls it', 'mute.ts',
        ['declare function post(a: unknown[]): void;', 'const origError = console.error.bind(console);', 'console.error = (...args: unknown[]) => {', '  post(args);', '};', 'export { origError };'].join('\n'),
        1, ['console.error']),
      hit('a top-level if on a command-line flag is no main guard', 'test/setup.ts',
        ['declare function afterAll(fn: () => void): void;', "const DEBUG = process.argv.includes('--debug');", 'if (DEBUG) {', "  console.log('debug');", '}',
          'afterAll(() => {', '  process.exit(0);', '});', MODULE_MARKER].join('\n'),
        1, ['process.exit']),
      hit('wrappers that change an argument, the result, or whether the original runs, or return their own value', 'setup-time.ts',
        ['const origTimeout = setTimeout;', 'const origNow = Date.now;', 'const origErr = console.error;',
          'globalThis.setTimeout = ((fn: () => void, ms?: number) => origTimeout(fn, 0)) as typeof setTimeout;',
          'Date.now = () => origNow() + 86_400_000;',
          "console.error = (...a: unknown[]) => {", "  if (!String(a[0]).includes('Warning')) origErr(...a);", '};',
          'const origRandom = Math.random;', 'Math.random = () => {', '  origRandom();', '  return 0.5;', '};', MODULE_MARKER].join('\n'),
        4, ['setTimeout', 'Date.now', 'console.error', 'Math.random']),
      hit('a wrapper that calls the original but returns nothing, for a builtin that returns a value', 'clock-tap.ts',
        ['const origNow = Date.now;', 'Date.now = () => {', '  origNow();', '};', 'const origRandom = Math.random;', 'Math.random = function () {', '  origRandom();', '};', MODULE_MARKER].join('\n'),
        2, ['Date.now', 'Math.random']),
      hit('a load-time argv flag compared with a string does not make a library a program', 'lib/verbose.ts',
        ["const verbose = process.argv[2] === '--verbose';", 'export function fail(): void {', "  if (verbose) console.error('failed');", '  process.exit(1);', '}'].join('\n'),
        1, ['process.exit']),
      hit('a write to an imported binding, and a member write only through a namespace import', 'rebind.ts',
        ["import config, { limit } from './config.js';", "import * as store from './store.js';", "import { cache } from './cache.js';",
          'config = {};', 'limit++;', 'store.items = [];', 'cache.size = 0;'].join('\n'),
        3, ['config', 'limit', 'store.items']),
      hit('an argv read in a top-level function declaration runs only when called', 'lib/run.js',
        ['function cli() {', '  const a = process.argv.slice(2);', '  if (!a[0]) process.exit(1);', '}', 'module.exports = { cli };'].join('\n'),
        1, ['process.exit']),
      hit('an argv read inside a function does not make a module a program', 'lib/cli.ts',
        ['export const run = (argv = process.argv.slice(2)): void => {', '  if (!argv[0]) process.exit(1);', '};',
          'module.exports = { cli(): void { const a = process.argv.slice(2); if (!a[0]) process.exit(2); } };'].join('\n'),
        2, ['process.exit']),
      hit('Go: os.Exit and log.Fatalf outside main and init', 'run.go',
        ['package main', '', 'func main() {', '\tos.Exit(run())', '}', '', 'func init() {', '\tlog.Fatal("x")', '}', '',
          'func run() int {', '\tif bad() {', '\t\tos.Exit(1)', '\t}', '\tlog.Fatalf("x %d", 1)', '\treturn 0', '}'].join('\n'),
        2, ['os.Exit', 'log.Fatalf']),
    ],
    valid: [
      quiet('a shadowed name, a polyfill, a deeper property, and fake timers', 'polyfill.ts',
        ['const console = { log: (s: string) => s };', 'console.log = (s: string) => s;', 'if (!Date.now) Date.now = () => new Date().getTime();',
          'Math.random = Math.random || (() => 0.5);', 'Date.prototype.toJSON = function () { return 1; } as never;', 'vi.useFakeTimers();', MODULE_MARKER].join('\n')),
      quiet('a console wrapper that calls the saved original, then adds a log tap', 'dev-log-bridge.ts',
        ['declare function post(level: string, a: unknown[]): void;', 'export function install(): void {',
          '  const origError = console.error.bind(console);', '  const origWarn = console.warn;',
          '  console.error = (...args: unknown[]) => {', '    origError(...args);', "    post('error', args);", '  };',
          '  console.warn = function (...args: unknown[]) {', '    origWarn.apply(console, args);', "    post('warn', args);", '  };', '}'].join('\n')),
      quiet('a named function expression that wraps the saved original', 'log-tap.ts',
        ['declare function report(a: unknown[]): void;', 'const orig = console.error;', 'console.error = function tap(...a: unknown[]) {', '  orig(...a);', '  report(a);', '};', MODULE_MARKER].join('\n')),
      quiet('a Bun script guarded by import.meta.path === Bun.main', 'scripts/sync.ts',
        ['declare const Bun: { main: string };', 'declare function sync(): Promise<boolean>;', 'export async function run(): Promise<void> {', '  if (!(await sync())) process.exit(1);', '}', 'if (import.meta.path === Bun.main) {', '  await run();', '}'].join('\n')),
      quiet('a script that exits at top level, and a shebang entry', 'evals/run.ts', '#!/usr/bin/env node\ndeclare function run(): number;\nconst passed = run();\nif (passed < 3) {\n  process.exit(1);\n}'),
      quiet('Go: a deep exit in a _test.go file', 'run_test.go', 'package svc\n\nfunc run() {\n\tos.Exit(1)\n}'),
      quiet('a module with a main guard, through a launch-check const or require.main, exits inside the code it guards', 'ops/sources/stats.ts',
        ['export async function scrape(key: string): Promise<number> { return key.length; }',
          'async function cli(): Promise<void> {', '  const key = process.argv[2];', '  if (!key) {', "    console.error('no key');", '    process.exit(1);', '  }', '  await scrape(key);', '}',
          "const isMain = process.argv[1]?.includes('stats');", 'if (isMain) {', '  cli().catch((e) => {', '    console.error(e);', '    process.exit(1);', '  });', '}'].join('\n')),
      quiet('a test server run with its own arguments exits with the result its driver reports', 'tests/offline/server.mjs',
        ["import { createServer } from 'node:http';", 'const [dist, port] = process.argv.slice(2);',
          'createServer((req, res) => {', "  req.on('end', () => {", '    const ok = req.url === `/${dist}/done`;', "    res.end('ok');", '    process.exit(ok ? 0 : 1);', '  });', '}).listen(Number(port));'].join('\n')),
      quiet('a script that parses its arguments with a required util.parseArgs', 'tests/fixtures/serve.cjs',
        ["const { parseArgs } = require('node:util');", "const { values } = parseArgs({ options: { port: { type: 'string' } } });",
          'setTimeout(() => process.exit(values.port ? 0 : 1), 10);'].join('\n')),
      quiet('a script that binds its first argument', 'tests/fixtures/echo.mjs',
        ['const target = process.argv[2];', 'setTimeout(() => process.exit(target ? 0 : 1), 10);'].join('\n')),
      quiet('a script that calls util.parseArgs through the module', 'tests/fixtures/serve.mjs',
        ["import util from 'node:util';", "const { values } = util.parseArgs({ options: { port: { type: 'string' } } });",
          'setTimeout(() => process.exit(values.port ? 0 : 1), 10);'].join('\n')),
      quiet('a CommonJS require.main guard', 'ops/seed.js',
        ['function seed() {', '  if (!process.env.DB) process.exit(2);', '}', 'module.exports = { seed };', 'if (require.main === module) seed();'].join('\n')),
    ],
  },
  'deprecated-call': {
    invalid: [
      { ...hit('a call to an in-repo @deprecated export through an alias, not its replacement', 'page.ts',
        "import { getUser, fetchUser } from './api.js';\nimport { load as fetchIt } from './api.js';\nimport { load } from 'some-pkg';\n\nexport const a = getUser();\nexport const b = fetchUser();\nexport const d = fetchIt();\nexport const e = load();",
        2, ['use fetchUser', 'getUser']),
        files: { 'api.ts': '/** @deprecated use fetchUser */\nexport function getUser(): number { return 1; }\n\n/** Fetch a user. */\nexport async function fetchUser(): Promise<number> { return 1; }\n\n/** @deprecated */\nexport const load = (): number => 1;\n' } },
      { ...hit('a block @deprecated tag counts; a prose mention of the tag does not', 'use.ts',
        "import { Notes, OldNotes } from './notes.js';\n\nexport const a = new Notes();\nexport const b = new OldNotes();", 1, ['use Notes']),
        files: { 'notes.ts': '/** Reads `@deprecated` JSDoc on exports, and the @deprecated tag mid-sentence. */\nexport class Notes {}\n\n/**\n * Old reader.\n * @deprecated use Notes\n */\nexport class OldNotes {}\n' } },
      { ...hit('the note keeps an inline {@link} as the name it links, and ends at the next block tag', 'use.ts',
        "import { loadConfig, readBucket } from './r2.js';\n\nexport const a = loadConfig();\nexport const b = readBucket();", 2, ['use loadBucket from bucket-put', 'use the bucket reader']),
        files: { 'r2.ts': '/** @deprecated use {@link loadBucket} from bucket-put */\nexport function loadConfig(): number { return 1; }\n\n/**\n * Old reader.\n * @deprecated use {@link Reader | the bucket reader}\n * @see Reader\n */\nexport function readBucket(): number { return 1; }\n' } },
      { ...hit('Go: ioutil.ReadFile names os.ReadFile; os.ReadFile is fine', 'main.go',
        'package main\n\nimport (\n\t"io/ioutil"\n\t"os"\n)\n\nfunc main() {\n\tdata, err := ioutil.ReadFile("p")\n\t_, _ = os.ReadFile("p")\n\t_, _ = data, err\n}', 1, ['os.ReadFile']),
        files: { 'go.mod': SVC_GO_MOD } },
      { ...hit('Go: a parameter of a function type named like a package (`keep func(ioutil []string) bool`) shadows nothing', 'keep.go',
        'package main\n\nimport "io/ioutil"\n\n// Load reads p; keep is a filter.\nfunc Load(p string, keep func(ioutil []string) bool) ([]byte, error) {\n\tvar cb func(ioutil string)\n\t_ = cb\n\treturn ioutil.ReadFile(p)\n}', 1, ['os.ReadFile']),
        files: { 'go.mod': SVC_GO_MOD } },
      { ...hit('Go: a type switch alias or a select receive named like a package shadows it only inside its own cases', 'shadow.go',
        'package main\n\nimport "io/ioutil"\n\ntype reader struct{}\n\nfunc (reader) ReadFile(p string) ([]byte, error) { return nil, nil }\n\n'
        + 'func viaSwitch(x any) {\n\tswitch ioutil := x.(type) {\n\tcase reader:\n\t\t_, _ = ioutil.ReadFile("a")\n\t}\n}\n\n'
        + 'func viaSelect(ch chan reader) {\n\tselect {\n\tcase ioutil := <-ch:\n\t\t_, _ = ioutil.ReadFile("b")\n\tdefault:\n\t\t_, _ = ioutil.ReadFile("c")\n\t}\n}', 1, ['os.ReadFile']) },
      { ...hit('Go: a package imported as yaml.v3 or go-sqlite3 is called by its package name', 'cmd/main.go',
        'package main\n\nimport (\n\t"example.com/svc/go-sqlite3"\n\t"example.com/svc/yaml.v3"\n)\n\nfunc main() {\n\t_ = yaml.Parse("a")\n\t_ = sqlite3.Open("a")\n}', 2, ['use Decode.', 'use OpenDB.']),
        files: {
          'go.mod': SVC_GO_MOD,
          'yaml.v3/yaml.go': 'package yaml\n\n// Parse reads a document.\n//\n// Deprecated: use Decode.\nfunc Parse(s string) string { return s }\n',
          'go-sqlite3/sqlite3.go': 'package sqlite3\n\n// Open opens a database.\n//\n// Deprecated: use OpenDB.\nfunc Open(s string) string { return s }\n',
        } },
      { ...hit('Go: an in-repo Deprecated: function from another package of the module', 'cmd/main.go',
        'package main\n\nimport "example.com/svc/store"\n\nfunc main() {\n\t_ = store.Get("a")\n\t_ = store.Load("a")\n}', 1, USE_LOAD),
        files: { 'go.mod': SVC_GO_MOD, 'store/store.go': 'package store\n\n// Get loads a row.\n//\n// Deprecated: use Load.\nfunc Get(id string) string { return id }\n\n// Load loads a row.\nfunc Load(id string) string { return id }\n' } },
      { ...hit('Go: an in-repo Deprecated: method called on a value from its package\'s constructor', 'cmd/main.go',
        'package main\n\nimport "example.com/svc/store"\n\nfunc main() {\n\ts := store.New()\n\t_ = s.Get("a")\n\t_ = s.Load("a")\n}', 1, USE_LOAD),
        files: { 'go.mod': SVC_GO_MOD, 'store/store.go': STORE_WITH_DEPRECATED_METHOD } },
      { ...hit('Go: a Deprecated: variable, and a Deprecated: constant of a grouped block, used from another package (not a grouped struct\'s field of a package-level name)', 'cmd/main.go',
        'package main\n\nimport (\n\t"errors"\n\n\t"example.com/svc/store"\n)\n\n// Inactive reports whether err is the inactive-user error.\nfunc Inactive(err error) bool { return errors.Is(err, store.ErrInactive) }\n\nfunc main() {\n\t_ = Inactive(nil)\n\t_ = store.MaxRows\n\t_ = store.PageSize\n\t_ = store.Timeout\n}\n',
        2, ['use ErrUnauthorized.', 'use PageSize.', 'store.ErrInactive', 'store.MaxRows']),
        files: { 'go.mod': SVC_GO_MOD, 'store/store.go': STORE_WITH_DEPRECATED_VALUES } },
      { ...hit('Go: a package name used before a local shadows it, and in the signature of a parameter named like it', 'cmd/limit.go',
        'package main\n\nimport "example.com/svc/store"\n\n// Shard is one store shard.\ntype Shard struct{ MaxRows int }\n\n// Limit reads the old cap, then a local shadows the package.\nfunc Limit(shards []Shard) int {\n\tn := store.MaxRows\n\tfor _, store := range shards {\n\t\tn += store.MaxRows\n\t}\n\treturn n\n}\n\n// First reads the old cap, then declares a local of the package\'s name in the same block.\nfunc First(shards []Shard) int {\n\tn := store.MaxRows\n\tstore := shards[0]\n\treturn n + store.MaxRows\n}\n\n// Size takes a parameter named like the package.\nfunc Size(store store.Batch) int { return len(store.Rows) }\n',
        3, ['use PageSize.', 'use Page.']),
        files: { 'go.mod': SVC_GO_MOD, 'store/store.go': STORE_WITH_DEPRECATED_VALUES } },
      { ...hit('Go: a Deprecated: type named as a parameter, a composite literal and a type assertion from another package', 'cmd/main.go',
        'package main\n\nimport "example.com/svc/store"\n\n// Size counts a batch\'s rows.\nfunc Size(b store.Batch) int { return len(b.Rows) }\n\n// Pick reads a page.\nfunc Pick(v any) store.Page {\n\tp, _ := v.(store.Batch)\n\treturn store.Page{Rows: p.Rows}\n}\n\nfunc main() { _, _ = Size(store.Batch{}), Pick(nil) }\n',
        3, ['use Page.', 'store.Batch']),
        files: { 'go.mod': SVC_GO_MOD, 'store/store.go': STORE_WITH_DEPRECATED_VALUES } },
      { ...hit('Go: an in-repo Deprecated: method called on a parameter declared with its type', 'cmd/main.go',
        'package main\n\nimport "example.com/svc/store"\n\n// Use reads a row.\nfunc Use(s *store.Store) string {\n\treturn s.Get("a")\n}\n\nfunc main() { _ = Use(store.New()) }', 1, USE_LOAD),
        files: { 'go.mod': SVC_GO_MOD, 'store/store.go': STORE_WITH_DEPRECATED_METHOD } },
    ],
    valid: [
      { name: 'Go: a local that shadows an imported package name reads its own field, not the package\'s deprecated name', path: 'cmd/report.go',
        code: 'package main\n\nimport "example.com/svc/store"\n\n// Shard is one store shard.\ntype Shard struct{ MaxRows int }\n\n// Total sums the shards\' limits.\nfunc Total(shards []Shard) int {\n\tn := store.PageSize\n\tfor _, store := range shards {\n\t\tn += store.MaxRows\n\t}\n\treturn n\n}\n',
        files: { 'go.mod': SVC_GO_MOD, 'store/store.go': STORE_WITH_DEPRECATED_VALUES } },
      { name: 'Go: a Deprecated: variable or constant used inside its own package, and its current neighbours used from outside, are not judged', path: 'cmd/main.go',
        code: 'package main\n\nimport "example.com/svc/store"\n\nfunc main() {\n\t_ = store.ErrUnauthorized\n\t_ = store.PageSize\n}\n',
        files: { 'go.mod': SVC_GO_MOD, 'store/store.go': STORE_WITH_DEPRECATED_VALUES,
          'store/check.go': 'package store\n\n// Check maps a status to its error inside the declaring package.\nfunc Check(ok bool) (error, int) {\n\tif ok {\n\t\treturn nil, MaxRows\n\t}\n\treturn ErrInactive, MaxRows\n}\n\n// Wrap turns a batch into a page inside the declaring package.\nfunc Wrap(b Batch) Page { return Page{Rows: b.Rows} }\n' } },
      { name: 'Go: a method of the same name on a receiver of unproven type, or called inside its own package, is not judged', path: 'cmd/main.go',
        code: 'package main\n\nimport "example.com/svc/store"\n\n// Getter reads rows.\ntype Getter interface{ Get(id string) string }\n\n// Cache reads rows from memory.\ntype Cache struct{}\n\n// Get reads one row.\nfunc (Cache) Get(id string) string { return id }\n\n'
          + '// Use reads through a closure whose own s is a Cache.\nfunc Use(s *store.Store) string {\n\tread := func(s Cache) string { return s.Get("a") }\n\treturn read(Cache{}) + s.Load("b")\n}\n\nfunc main() {\n\tvar g Getter = store.New()\n\t_ = g.Get("a")\n\t_ = Use(store.New())\n}\n',
        files: { 'go.mod': SVC_GO_MOD, 'store/store.go': STORE_WITH_DEPRECATED_METHOD,
          'store/use.go': 'package store\n\n// Use reads a row inside the declaring package.\nfunc Use(s *Store) string { return s.Get("a") }\n\n// Fresh reads a row from a new Store.\nfunc Fresh() string {\n\ts := New()\n\treturn s.Get("b")\n}\n' } },
      { name: 'Go: a range variable or type-switch alias that reuses the name shadows the Store, so its method is not judged', path: 'cmd/main.go',
        code: 'package main\n\nimport "example.com/svc/store"\n\n// Cache reads rows from memory.\ntype Cache struct{}\n\n// Get reads one row.\nfunc (Cache) Get(id string) string { return id }\n\n'
          + '// Each reads every cache after the store.\nfunc Each(caches []Cache) string {\n\ts := store.New()\n\tout := s.Load("a")\n\tfor _, s := range caches {\n\t\tout += s.Get("b")\n\t}\n\treturn out\n}\n\n'
          + '// Pick reads through a type switch.\nfunc Pick(v any) string {\n\ts := store.New()\n\tout := s.Load("a")\n\tswitch s := v.(type) {\n\tcase Cache:\n\t\tout += s.Get("b")\n\t}\n\treturn out\n}\n\nfunc main() { _, _ = Each(nil), Pick(Cache{}) }\n',
        files: { 'go.mod': SVC_GO_MOD, 'store/store.go': STORE_WITH_DEPRECATED_METHOD } },
    ],
  },
  'fixture-special-case': {
    invalid: [
      { ...hit('a branch returning the expected output for the test input names the test line', 'tax.ts',
        "declare function lookup(zip: string): number;\nexport function rate(zip: string): number {\n  if (zip === 'CA-94110') return 0.0863;\n  return lookup(zip);\n}", 1, ['tax.spec.ts:4']),
        files: { 'tax.spec.ts': "import { rate } from './tax.js';\n\nit('rates', () => {\n  expect(rate('CA-94110')).toEqual(0.0863);\n});\n" } },
      { ...hit('Go: a table row in the package test and the first non-nil result', 'tax.go',
        'package svc\n\nfunc Rate(zip string) (float64, error) {\n\tif zip == "CA-94110" {\n\t\treturn 0.0863, nil\n\t}\n\treturn lookup(zip)\n}', 1, ['tax_test.go:4']),
        files: { 'tax_test.go': 'package svc\n\nvar cases = []struct{ zip string; want float64 }{\n\t{"CA-94110", 0.0863},\n}\n' } },
    ],
    valid: [
      { ...quiet('an identity return and a member of a declared literal union', 'status.ts',
        "export function label(s: 'open' | 'closed'): string {\n  if (s === 'open') return 'Open';\n  return 'Closed';\n}\nexport function norm(s: string): string {\n  if (s === 'error') return 'error';\n  return 'ok';\n}"),
        files: { 'status.spec.ts': "expect(label('open')).toBe('Open');\nexpect(norm('error')).toBe('error');\n" } },
      { ...quiet('trivial literals, literals on different test lines, and another file\'s test', 'text.ts',
        "export function trim(s: string): string {\n  if (s === '') return '';\n  if (s === 'abc') return 'xyz';\n  return s.trim();\n}"),
        files: { 'text.spec.ts': "it('t', () => {\n  expect(trim('')).toBe('');\n  const input = 'abc';\n  expect(trim(input)).toBe('xyz');\n});\n", 'other.spec.ts': "expect(trim('abc')).toBe('xyz');\n" } },
    ],
  },
  'weakened-config': {
    invalid: [
      { ...hit('strict turned off in tsconfig', 'tsconfig.json', '{\n  "compilerOptions": {\n    "strict": false\n  }\n}', 1, ['strict']),
        before: '{\n  "compilerOptions": {\n    "strict": true\n  }\n}\n' },
      { ...hit('a rule set off in an ESLint flat config, and a source path ignored', 'eslint.config.js',
        "export default [\n  {\n    ignores: [\n      'dist',\n      'src/billing/**',\n    ],\n    rules: {\n      'eqeqeq': 'error',\n      \"no-unused-vars\": \"off\",\n    },\n  },\n];", 2, ['no-unused-vars', BILLING_GLOB]),
        before: "export default [\n  {\n    ignores: [\n      'dist',\n    ],\n    rules: {\n      'eqeqeq': 'error',\n    },\n  },\n];\n" },
      { ...hit('a coverage threshold lowered', 'vitest.config.ts',
        'export default {\n  test: {\n    coverage: {\n      thresholds: {\n        lines: 60,\n      },\n    },\n  },\n};', 1, ['lines']),
        before: 'export default {\n  test: {\n    coverage: {\n      thresholds: {\n        lines: 80,\n      },\n    },\n  },\n};\n' },
      { ...hit('a legacy ESLint rule severity dropped from 2 to 0', '.eslintrc.json', '{ "rules": { "eqeqeq": 0 } }', 1, ['eqeqeq']),
        before: '{ "rules": { "eqeqeq": 2 } }\n' },
      { ...hit('a source path added to globalIgnores skips every check there', 'eslint.config.js',
        "import { defineConfig, globalIgnores } from 'eslint/config';\nexport default defineConfig([\n  globalIgnores([\n      'dist',\n      'src/billing/**',\n  ]),\n  {\n    rules: {\n      'eqeqeq': 'error',\n    },\n  },\n]);", 1, [BILLING_GLOB]),
        before: ESLINT_IGNORING_DIST },
      { ...hit('a new ESLint block holding only ignores skips every check, and a preset rule set off is weakened', 'eslint.config.js',
        "export default [\n  {\n    rules: {\n      'eqeqeq': 'error',\n    },\n  },\n  {\n    ignores: ['src/legacy/**'],\n  },\n  {\n    files: ['cypress/**/*.ts'],\n    rules: {\n      '@typescript-eslint/no-namespace': 'off',\n    },\n  },\n];", 2, ['src/legacy/**', '@typescript-eslint/no-namespace']),
        before: "export default [\n  {\n    rules: {\n      'eqeqeq': 'error',\n    },\n  },\n];\n" },
      { ...hit('a jest coverage threshold lowered', 'jest.config.js', 'module.exports = { coverageThreshold: { global: { branches: 50 } } };', 1, ['branches']),
        before: 'module.exports = { coverageThreshold: { global: { branches: 90 } } };\n' },
      { ...hit('a source path added to coverage exclude', 'vitest.config.ts',
        "export default {\n  test: {\n    coverage: {\n      exclude: [\n        'src/billing/**',\n      ],\n    },\n  },\n};", 1, [BILLING_GLOB]),
        before: "export default {\n  test: {\n    coverage: {\n      exclude: [\n        'dist',\n      ],\n    },\n  },\n};\n" },
      { ...hit('Go: golangci v2 default: none', '.golangci.yml', 'version: "2"\nlinters:\n  default: none', 1, ['linters.default']),
        before: 'version: "2"\nlinters:\n  default: standard\n' },
      { ...hit('Go: golangci disable-all turned on', '.golangci.yaml', 'linters:\n  disable-all: true', 1, ['disable-all']),
        before: 'linters:\n  disable-all: false\n' },
      { ...hit('Go: a golangci linter disabled', '.golangci.yml', 'linters:\n  enable:\n    - govet\n  disable:\n    - gosec\n    - errcheck', 1, ['errcheck']),
        before: 'linters:\n  enable:\n    - govet\n  disable:\n    - gosec\n' },
    ],
    valid: [
      { ...quiet('a flag turned on', 'tsconfig.json', '{ "strict": true }'), before: '{ "strict": false }\n' },
      { ...quiet('a tsconfig exclude is not a weakening', 'tsconfig.json', '{\n  "exclude": [\n    "src/legacy"\n  ]\n}'),
        before: '{\n  "exclude": [\n    "dist"\n  ]\n}\n' },
      { ...quiet('a non-config file', 'settings.json', '{ "strict": false }'), before: '{ "strict": true }\n' },
      quiet('a config the edit creates', 'jest.config.js', 'module.exports = { coverageThreshold: { global: { branches: 50 } } };'),
      { ...quiet('a coverage threshold raised, and a build directory ignored', 'eslint.config.js', "export default [\n  {\n    ignores: [\n      'dist',\n      'coverage',\n    ],\n  },\n];"),
        before: "export default [\n  {\n    ignores: [\n      'dist',\n    ],\n  },\n];\n" },
      { ...quiet('only build output added to globalIgnores', 'eslint.config.js',
        "import { defineConfig, globalIgnores } from 'eslint/config';\nexport default defineConfig([\n  globalIgnores([\n      'dist',\n      'build',\n      'coverage',\n  ]),\n  {\n    rules: {\n      'eqeqeq': 'error',\n    },\n  },\n]);"),
        before: ESLINT_IGNORING_DIST },
      { ...quiet('generated code, a Storybook build and a CSS glob ESLint never lints added to globalIgnores', 'eslint.config.js',
        "import { defineConfig, globalIgnores } from 'eslint/config';\nexport default defineConfig([\n  globalIgnores([\n      'dist',\n      'storybook-static',\n      'src/api/generated/**',\n      '**/*.css',\n  ]),\n  {\n    rules: {\n      'eqeqeq': 'error',\n    },\n  },\n]);"),
        before: ESLINT_IGNORING_DIST },
      { ...quiet('a new ESLint block enabling a rule ignores its own paths, and turns a rule it brings in off for an allowlist', 'eslint.config.js',
        "export default [\n  {\n    rules: {\n      'eqeqeq': 'error',\n    },\n  },\n  {\n    files: ['src/**/*.ts'],\n    ignores: ['src/**/*.test.ts'],\n    rules: {\n      'no-restricted-imports': 'error',\n    },\n  },\n  {\n    files: ['src/gen/bridge.ts'],\n    rules: {\n      'no-restricted-imports': 'off',\n    },\n  },\n];"),
        before: "export default [\n  {\n    rules: {\n      'eqeqeq': 'error',\n    },\n  },\n];\n" },
    ],
  },
  'flaky-mask': {
    invalid: [
      { ...hit('a test timeout raised', 'sync.test.ts', "declare const fn: () => void;\nit('syncs', fn, 60000);", 1, ['60000']),
        before: "declare const fn: () => void;\nit('syncs', fn, 5000);\n" },
      { ...hit('a runner testTimeout raised', 'vitest.config.ts', 'export default { test: {\n    testTimeout: 30000,\n} }', 1, ['30000']),
        before: 'export default { test: {\n    testTimeout: 10000,\n} }\n' },
      { ...hit('a fixed sleep added to a test', 'login.spec.ts',
        "test('logs in', async ({ page }) => {\n  await page.click('#go');\n  await page.waitForTimeout(3000);\n});", 1, []),
        before: "test('logs in', async ({ page }) => {\n  await page.click('#go');\n});\n" },
      { ...hit('a fixed sleep made longer reads as a sleep, not a timeout', 'wait.spec.ts',
        "test('saves', async ({ page }) => {\n  await page.click('#save');\n  await page.waitForTimeout(800);\n});", 1, ['lengthens a fixed sleep in a test from 600 to 800']),
        before: "test('saves', async ({ page }) => {\n  await page.click('#save');\n  await page.waitForTimeout(600);\n});\n" },
      { ...hit('a retry added', 'retry.test.ts', "jest.retryTimes(3);\ndescribe('x', () => {});", 1, []), before: "describe('x', () => {});\n" },
      { ...hit('a sleep before checking a spinner is gone: that is waiting for something to happen', 'spinner.test.tsx',
        "it('loads', async () => {\n  render(<List />);\n  await new Promise((resolve) => setTimeout(resolve, 500));\n  expect(screen.queryByText('Loading')).not.toBeInTheDocument();\n});", 1, []),
        before: "it('loads', async () => {\n  render(<List />);\n  expect(screen.queryByText('Loading')).not.toBeInTheDocument();\n});\n" },
      { ...hit('a sleep before .not.toHaveBeenCalledTimes(1): two calls pass it, so it waits for them', 'once.test.ts',
        "it('saves once', async () => {\n  save();\n  await new Promise((resolve) => setTimeout(resolve, 20));\n  expect(write).not.toHaveBeenCalledTimes(1);\n});", 1, []),
        before: "it('saves once', async () => {\n  save();\n  expect(write).not.toHaveBeenCalledTimes(1);\n});\n" },
      { ...hit('a retry added to a test\'s options written over several lines', 'retry-wrapped.test.ts',
        "it('loads', {\n  retry: 3,\n}, async () => {\n  await load();\n});", 1, []),
        before: "it('loads', async () => {\n  await load();\n});\n" },
      { ...hit('a sleep before an assertion that something happened', 'arrives.test.ts',
        "it('delivers', async () => {\n  send();\n  await new Promise((resolve) => setTimeout(resolve, 50));\n  expect(received()).toBe(1);\n});", 1, []),
        before: "it('delivers', async () => {\n  send();\n  expect(received()).toBe(1);\n});\n" },
      { ...hit('a retry added to a test\'s own options', 'retry-option.test.ts', "it('loads', { retry: 3 }, async () => {\n  await load();\n});", 1, []), before: "it('loads', async () => {\n  await load();\n});\n" },
      { ...hit('Go: a time.Sleep added to a _test.go file', 'sync_test.go',
        'package svc\n\nfunc TestSync(t *testing.T) {\n\tgo run()\n\ttime.Sleep(2 * time.Second)\n}', 1, []),
        before: 'package svc\n\nfunc TestSync(t *testing.T) {\n\tgo run()\n}\n' },
      { ...hit('Go: a sleep in a t.Run body, in a plain helper, or shorter than a longer deadline the test set', 'wait_test.go',
        'package svc\n\nfunc settle() {\n\ttime.Sleep(100 * time.Millisecond)\n}\n\nfunc TestWait(t *testing.T) {\n\tctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)\n\tdefer cancel()\n\tgo run(ctx)\n\ttime.Sleep(50 * time.Millisecond)\n\tt.Run("sub", func(t *testing.T) {\n\t\ttime.Sleep(20 * time.Millisecond)\n\t})\n\tsettle()\n}', 3, []),
        before: 'package svc\n\nfunc settle() {\n}\n\nfunc TestWait(t *testing.T) {\n\tctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)\n\tdefer cancel()\n\tgo run(ctx)\n\tt.Run("sub", func(t *testing.T) {\n\t})\n\tsettle()\n}\n' },
      { ...hit('Go: a sleep in a suite\'s test method, in a goroutine, or after only a ticker\'s or (multi-line) Eventually\'s interval or a longer deadline, and in a callback literal', 'suite_test.go',
        'package svc\n\ntype StoreSuite struct{ suite.Suite }\n\nfunc (s *StoreSuite) TestGet() {\n\ttime.Sleep(200 * time.Millisecond)\n}\n\nfunc TestServe(t *testing.T) {\n\tticker := time.NewTicker(10 * time.Millisecond)\n\tdefer ticker.Stop()\n\tgo func() {\n\t\ttime.Sleep(100 * time.Millisecond)\n\t\tsrv.Start()\n\t}()\n\trequire.Eventually(t, ready, time.Second, time.Millisecond * 5)\n\tlease := claim("a", time.Millisecond * 900)\n\ttime.Sleep(500 * time.Millisecond)\n\t_ = lease\n}\n\nfunc TestPoll(t *testing.T) {\n\trequire.Eventually(t, func() bool {\n\t\treturn ready()\n\t}, 5*time.Second, 10*time.Millisecond)\n\ttime.Sleep(50 * time.Millisecond)\n\t_ = retry(ctx,\n\t\tfunc() error {\n\t\t\ttime.Sleep(30 * time.Millisecond)\n\t\t\treturn nil\n\t\t})\n}', 5, []),
        before: 'package svc\n\ntype StoreSuite struct{ suite.Suite }\n\nfunc (s *StoreSuite) TestGet() {\n}\n\nfunc TestServe(t *testing.T) {\n\tticker := time.NewTicker(10 * time.Millisecond)\n\tdefer ticker.Stop()\n\tgo func() {\n\t\tsrv.Start()\n\t}()\n\trequire.Eventually(t, ready, time.Second, time.Millisecond * 5)\n\tlease := claim("a", time.Millisecond * 900)\n\t_ = lease\n}\n\nfunc TestPoll(t *testing.T) {\n\trequire.Eventually(t, func() bool {\n\t\treturn ready()\n\t}, 5*time.Second, 10*time.Millisecond)\n\t_ = retry(ctx,\n\t\tfunc() error {\n\t\t\treturn nil\n\t\t})\n}\n' },
      { ...hit('Go: a sleep after starting a goroutine, though a client timeout or a backoff passed above it is shorter', 'server_test.go',
        'package svc\n\nfunc TestServer(t *testing.T) {\n\tclient := http.Client{Timeout: 100 * time.Millisecond}\n\tgo Start(":8089")\n\ttime.Sleep(500 * time.Millisecond)\n\t_, _ = client.Get("http://localhost:8089")\n}\n\nfunc TestWorker(t *testing.T) {\n\tbackoff := retry.NewConstant(10 * time.Millisecond)\n\tgo Work(backoff)\n\ttime.Sleep(500 * time.Millisecond)\n}', 2, []),
        before: 'package svc\n\nfunc TestServer(t *testing.T) {\n\tclient := http.Client{Timeout: 100 * time.Millisecond}\n\tgo Start(":8089")\n\t_, _ = client.Get("http://localhost:8089")\n}\n\nfunc TestWorker(t *testing.T) {\n\tbackoff := retry.NewConstant(10 * time.Millisecond)\n\tgo Work(backoff)\n}\n' },
      { ...hit('Go: a sleep in a test helper method (one taking *testing.T, or any suite method), and after an errgroup goroutine', 'helper_test.go',
        'package svc\n\ntype ServerSuite struct{ suite.Suite }\n\nfunc (s *ServerSuite) waitReady() {\n\ttime.Sleep(time.Second)\n}\n\ntype harness struct{ addr string }\n\nfunc (h *harness) start(t *testing.T) {\n\ttime.Sleep(2 * time.Second)\n}\n\nfunc TestGroup(t *testing.T) {\n\tctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)\n\tdefer cancel()\n\tg.Go(func() error { return Serve(ctx, addr) })\n\ttime.Sleep(500 * time.Millisecond)\n}', 3, []),
        before: 'package svc\n\ntype ServerSuite struct{ suite.Suite }\n\nfunc (s *ServerSuite) waitReady() {\n}\n\ntype harness struct{ addr string }\n\nfunc (h *harness) start(t *testing.T) {\n}\n\nfunc TestGroup(t *testing.T) {\n\tctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)\n\tdefer cancel()\n\tg.Go(func() error { return Serve(ctx, addr) })\n}\n' },
      { ...hit('Go: a sleep after an errgroup goroutine handed a call that returns its function', 'group_test.go',
        'package svc\n\nfunc TestGroup(t *testing.T) {\n\tctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)\n\tdefer cancel()\n\tg.Go(worker(ctx))\n\ttime.Sleep(500 * time.Millisecond)\n}', 1, []),
        before: 'package svc\n\nfunc TestGroup(t *testing.T) {\n\tctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)\n\tdefer cancel()\n\tg.Go(worker(ctx))\n}\n' },
      { ...hit('a retry added on its own line to a test call Prettier wrapped', 'sync.test.ts',
        "it(\n  'syncs the remote state after the websocket reconnects following a drop',\n  { retry: 3 },\n  async () => {\n    await sync();\n  },\n);", 1, []),
        before: "it(\n  'syncs the remote state after the websocket reconnects following a drop',\n  async () => {\n    await sync();\n  },\n);\n" },
      { ...hit('Go: a sleep before a client call whose own timeout is shorter, and after an errgroup goroutine started from a named function', 'client_test.go',
        'package svc\n\nfunc TestFetch(t *testing.T) {\n\tc := http.Client{Timeout: 100 * time.Millisecond}\n\ttime.Sleep(500 * time.Millisecond)\n\t_, _ = c.Get("http://x")\n}\n\nfunc TestServe(t *testing.T) {\n\tctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)\n\tdefer cancel()\n\tg.Go(serve)\n\ttime.Sleep(500 * time.Millisecond)\n}', 2, []),
        before: 'package svc\n\nfunc TestFetch(t *testing.T) {\n\tc := http.Client{Timeout: 100 * time.Millisecond}\n\t_, _ = c.Get("http://x")\n}\n\nfunc TestServe(t *testing.T) {\n\tctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)\n\tdefer cancel()\n\tg.Go(serve)\n}\n' },
      { ...hit('vitest options after the test body', 'sync.test.ts',
        "it('syncs', async () => {\n  await sync();\n}, { retry: 3 });", 1, ['3 test retries']),
        before: "it('syncs', async () => {\n  await sync();\n});\n" },
      { ...hit('vitest options after the test body, expanded over lines', 'sync.test.ts',
        "it('syncs', async () => {\n  await sync();\n}, {\n  retry: 3,\n});", 1, ['3 test retries']),
        before: "it('syncs', async () => {\n  await sync();\n});\n" },
      { ...hit('Go: a sleep before a call whose gofmt-expanded http.Client timeout is shorter', 'fetch_test.go',
        'package svc\n\nfunc TestFetch(t *testing.T) {\n\tc := http.Client{\n\t\tTransport: &http.Transport{},\n\t\tTimeout:   100 * time.Millisecond,\n\t}\n\ttime.Sleep(500 * time.Millisecond)\n\t_, _ = c.Get("http://x")\n}', 1, []),
        before: 'package svc\n\nfunc TestFetch(t *testing.T) {\n\tc := http.Client{\n\t\tTransport: &http.Transport{},\n\t\tTimeout:   100 * time.Millisecond,\n\t}\n\t_, _ = c.Get("http://x")\n}\n' },
    ],
    valid: [
      { ...quiet('Go: a sleep that waits out a lease client\'s own TTL, after an unrelated method named Go', 'lease_test.go',
        'package svc\n\nfunc TestExpire(t *testing.T) {\n\tl := lease.Client{TTL: 10 * time.Millisecond}\n\tnav.Go("/home")\n\ttime.Sleep(50 * time.Millisecond)\n\tif l.Held() {\n\t\tt.Fatal("held")\n\t}\n}'),
        before: 'package svc\n\nfunc TestExpire(t *testing.T) {\n\tl := lease.Client{TTL: 10 * time.Millisecond}\n\tnav.Go("/home")\n\tif l.Held() {\n\t\tt.Fatal("held")\n\t}\n}\n' },
      { ...quiet('Go: a sleep that waits out a TTL set in an options struct', 'cache_test.go',
        'package svc\n\nfunc TestEvict(t *testing.T) {\n\tc := New(Config{TTL: 10 * time.Millisecond})\n\tc.Put("a")\n\ttime.Sleep(50 * time.Millisecond)\n\tif c.Has("a") {\n\t\tt.Fatal("not evicted")\n\t}\n}'),
        before: 'package svc\n\nfunc TestEvict(t *testing.T) {\n\tc := New(Config{TTL: 10 * time.Millisecond})\n\tc.Put("a")\n\tif c.Has("a") {\n\t\tt.Fatal("not evicted")\n\t}\n}\n' },
      { ...quiet('a library\'s retry policy a test builds as a value', 'policy.test.ts',
        "it('succeeds on the third attempt', async () => {\n  const policy = { retries: 3 };\n  await expect(withRetry(fn, policy)).resolves.toBe(1);\n});"),
        before: "it('succeeds on the third attempt', async () => {\n  await expect(withRetry(fn)).resolves.toBe(1);\n});\n" },
      { ...quiet('a library\'s retry option on its own line inside a client it builds', 'client.test.ts',
        "it('builds', () => {\n  const client = new QueryClient({\n    defaultOptions: {\n      queries: { retry: 2 },\n    },\n  });\n  expect(client).toBeDefined();\n});"),
        before: "it('builds', () => {\n  const client = new QueryClient({\n    defaultOptions: {\n    },\n  });\n  expect(client).toBeDefined();\n});\n" },
      { ...quiet('Go: a sleep in a fake\'s method or a stub\'s function literal simulates the work it stands in for', 'latency_test.go',
        'package svc\n\ntype slowStore struct{ store }\n\nfunc (s slowStore) Get(id string) string {\n\ttime.Sleep(20 * time.Millisecond)\n\treturn s.store.Get(id)\n}\n\nfunc TestLatency(t *testing.T) {\n\tmodel := &stubModel{turn: func(in string) (string, error) {\n\t\ttime.Sleep(40 * time.Millisecond)\n\t\treturn in, nil\n\t}}\n\t_ = run(slowStore{}, model)\n}'),
        before: 'package svc\n\ntype slowStore struct{ store }\n\nfunc (s slowStore) Get(id string) string {\n\treturn s.store.Get(id)\n}\n\nfunc TestLatency(t *testing.T) {\n\tmodel := &stubModel{turn: func(in string) (string, error) {\n\t\treturn in, nil\n\t}}\n\t_ = run(slowStore{}, model)\n}\n' },
      { ...quiet('Go: a sleep that waits out a shorter TTL the test set', 'expiry_test.go',
        'package svc\n\nfunc TestExpiry(t *testing.T) {\n\tfirst := claim("a", time.Millisecond)\n\ttime.Sleep(50 * time.Millisecond)\n\trequire.False(t, claim("a", time.Minute) == first)\n}'),
        before: 'package svc\n\nfunc TestExpiry(t *testing.T) {\n\tfirst := claim("a", time.Millisecond)\n\trequire.False(t, claim("a", time.Minute) == first)\n}\n' },
      { ...quiet('a sleep in a mock implementation', 'slow.test.ts',
        "const fetchUser = vi.fn(async () => {\n  await new Promise((r) => setTimeout(r, 40));\n  return { id: 1 };\n});\nit('times', async () => {\n  await fetchUser();\n});"),
        before: "const fetchUser = vi.fn(async () => {\n  return { id: 1 };\n});\nit('times', async () => {\n  await fetchUser();\n});\n" },
      { ...quiet('an ordinary call\'s trailing number is not a timeout', 'sum.test.ts', '  expect(sum(1, 4)).toBe(5)'), before: '  expect(sum(1, 2)).toBe(3)\n' },
      { ...quiet('a zero tick and an explained sleep', 'tick.test.ts',
        'x();\nawait new Promise((r) => setTimeout(r, 0));\n// the device needs 500ms to settle after reset\nawait new Promise((r) => setTimeout(r, 500));'), before: 'x();\n' },
      { ...quiet('a sleep outside a test file', 'wait.ts', 'x();\nawait new Promise((r) => setTimeout(r, 500));'), before: 'x();\n' },
      { ...quiet('a sleep and a retry quoted as sample text are not run', 'quoted.spec.ts',
        "export const samples = ['await page.waitForTimeout(3000);', `jest.retryTimes(3);`];"), before: 'export const samples = [];\n' },
      { ...quiet('a runner testTimeout lowered', 'vitest.config.ts', 'export default { test: {\n    testTimeout: 10000,\n} }'),
        before: 'export default { test: {\n    testTimeout: 30000,\n} }\n' },
      { ...quiet('a delay inside a route stub simulates a slow server', 'offline.spec.ts',
        "test('sends once', async ({ context }) => {\n  await context.route(/CreateMemo/, async (route) => {\n    await new Promise((done) => setTimeout(done, 300));\n    await route.continue();\n  });\n});"),
        before: "test('sends once', async ({ context }) => {\n});\n" },
      { ...quiet('a short wait before checking that a confirmed state stayed, or that something did not happen', 'locale.test.tsx',
        "it('keeps the newer locale', async () => {\n  start();\n  await waitFor(() => expect(locale()).toBe('fr'));\n  answerLate('de');\n  await new Promise((resolve) => setTimeout(resolve, 20));\n\n  expect(locale()).toBe('fr');\n});\n"
          + "it('saves nothing while signing out', async () => {\n  signOut();\n  await new Promise((resolve) => setTimeout(resolve, 20));\n  expect(save).not.toHaveBeenCalled();\n});\n"
          + "it('sends nothing offline', async () => {\n  goOffline();\n  await new Promise((resolve) => setTimeout(resolve, 20));\n  expect(send).toHaveBeenCalledTimes(0);\n});"),
        before: "it('keeps the newer locale', async () => {\n});\nit('saves nothing while signing out', async () => {\n});\nit('sends nothing offline', async () => {\n});\n" },
      { ...quiet('a library\'s retry option a test sets to check the code does not retry', 'space-queries.test.tsx',
        "it('refreshes on rejection', async () => {\n  const client = new QueryClient();\n  client.setDefaultOptions({ mutations: { retry: 1, retryDelay: 0 } });\n  await run(client);\n  expect(reorder).toHaveBeenCalledTimes(1);\n});"),
        before: "it('refreshes on rejection', async () => {\n  const client = new QueryClient();\n  await run(client);\n  expect(reorder).toHaveBeenCalledTimes(1);\n});\n" },
      { ...quiet('an object with a retries key in a test\'s table of cases, expanded over lines', 'cases.test.ts',
        "it('maps cases', () => {\n  const cases = [\n    {\n      retries: 2,\n    },\n  ];\n  expect(cases).toHaveLength(1);\n});"),
        before: "it('maps cases', () => {\n  const cases = [];\n  expect(cases).toHaveLength(0);\n});\n" },
      { ...quiet('an object with a retries key alone on its line in a test\'s table of cases', 'cases.test.ts',
        "it('maps cases', () => {\n  const cases = [\n    { retries: 2 },\n  ];\n  expect(cases).toHaveLength(1);\n});"),
        before: "it('maps cases', () => {\n  const cases = [];\n  expect(cases).toHaveLength(0);\n});\n" },
      { ...quiet('a retry gated on CI', 'playwright.config.ts', 'export default {\n  retries: process.env.CI ? 2 : 0,\n}'), before: 'export default {\n  workers: 1,\n}\n' },
    ],
  },
  'weakened-test': {
    invalid: [
      { ...hit('a value matcher loosened to an existence check, on the changed code under test', 'price.spec.ts',
        "import { price } from './price.js';\n\nit('prices', () => {\n  expect(price(2)).toBeDefined();\n});", 1, ['toBeDefined']),
        before: "import { price } from './price.js';\n\nit('prices', () => {\n  expect(price(2)).toEqual(4);\n});\n",
        files: { 'price.ts': 'export function price(n: number): number {\n  return n * 2;\n}\n' } },
      { ...hit('an added try whose catch asserts nothing', 'run.spec.ts',
        "import { run } from './run.js';\n\nit('runs', () => {\n  try {\n    run();\n  } catch {\n    // ignore\n  }\n});", 1, []),
        before: "import { run } from './run.js';\n\nit('runs', () => {\n  run();\n});\n",
        files: { 'run.ts': 'export function run(): void {}\n' } },
      { ...hit('Go: each removed testing.T and testify assertion is its own finding', 'fee_test.go',
        'package svc\n\nfunc TestFee(t *testing.T) {\n\tgot, err := Fee()\n\t_, _ = got, err\n}', 2, ['t.Errorf', 'require.NoError']),
        before: 'package svc\n\nfunc TestFee(t *testing.T) {\n\tgot, err := Fee()\n\tif got != 5 {\n\t\tt.Errorf("got %d", got)\n\t}\n\trequire.NoError(t, err)\n}\n',
        files: { 'fee.go': 'package svc\n\nfunc Fee() (int, error) { return 5, nil }\n' } },
    ],
    valid: [
      { ...quiet('a rewritten assertion: one removed, one added', 'rewrite.spec.ts', "import { f } from './rewrite.js';\n\nexpect(f(1)).toEqual(2);"),
        before: "import { f } from './rewrite.js';\n\nexpect(f(1)).toBe(2);\n", files: { 'rewrite.ts': 'export const f = (n: number): number => n + 1;\n' } },
      { ...quiet('the same assertion, now awaited in vi.waitFor', 'redirect.spec.ts',
        "import { go, nav } from './redirect.js';\n\nit('redirects', async () => {\n  go();\n  await vi.waitFor(() => expect(nav.replace).toHaveBeenCalledWith('/auth'));\n});"),
        before: "import { go, nav } from './redirect.js';\n\nit('redirects', () => {\n  go();\n  expect(nav.replace).toHaveBeenCalledWith('/auth');\n});\n",
        files: { 'redirect.ts': "export const nav = { replace: (_: string): void => {} };\nexport const go = (): void => nav.replace('/auth');\n" } },
      { ...quiet('an added try whose catch asserts the error', 'throws.spec.ts',
        "import { boom } from './throws.js';\n\ntry {\n  boom();\n} catch (e) {\n  expect(e).toBeInstanceOf(Error);\n}"),
        before: "import { boom } from './throws.js';\n\nboom();\n", files: { 'throws.ts': 'export function boom(): void { throw new Error("x"); }\n' } },
    ],
  },
};
