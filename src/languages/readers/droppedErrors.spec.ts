/**
 * dropped-error: a catch that drops the error and returns a default around I/O
 * (CWE-390; SonarJS S2486's unreferenced catch, narrowed).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers, LanguageRegistry } from '../index.js';
import { findDroppedErrors } from './droppedErrors.js';
import { detectDroppedErrors } from '../../phase/rules/shortcuts.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/**
 * Parse `source` as TypeScript and list its dropped errors as `line:value:io`.
 * @param source - The source text.
 * @returns One entry per catch.
 */
async function dropped(source: string): Promise<string[]> {
  const adapter = LanguageRegistry.getInstance().getAdapterForFile('a.ts');
  if (!adapter) throw new Error('no adapter');
  const ast = await adapter.parse('a.ts', source);
  return findDroppedErrors(ast.root, source).map((d) => `${d.line}:${d.value}:${d.io}`);
}

describe('dropped-error', () => {
  it('reports a default returned over awaited I/O, with or without a binding', async () => {
    expect(await dropped([
      'export async function rows(sql: string): Promise<unknown[]> {',
      '  try { return await db.query(sql) } catch { return [] }',
      '}',
      'export async function user(id: string): Promise<unknown> {',
      '  try {',
      '    return await fetchUser(id);',
      '  } catch (err) {',
      '    return null;',
      '  }',
      '}',
    ].join('\n'))).toEqual(['2:[]:await', '8:null:await']);
  });

  it('reports an fs or fetch call without await', async () => {
    expect(await dropped([
      "import { readFileSync } from 'node:fs';",
      "const cp = require('child_process');",
      "export function cfg(): string { try { return readFileSync('c', 'utf8') } catch { return '' } }",
      "export function sh(): string { try { return cp.execSync('ls').toString() } catch { return '' } }",
      "export function go(): unknown { try { return fetch('/x') } catch { return {} } }",
    ].join('\n'))).toEqual(["3:'':readFileSync", "4:'':cp.execSync", '5:{}:fetch']);
  });

  it('does not report a pure parse fallback, a used or rethrown error, or a non-default return', async () => {
    expect(await dropped([
      'export function p(s: string): unknown { try { return JSON.parse(s) } catch { return null } }',
      'export async function a(): Promise<unknown> { try { return await q() } catch (e) { log(e); return [] } }',
      'export async function b(): Promise<unknown> { try { return await q() } catch (e) { throw e } }',
      'export async function c(): Promise<unknown> { try { return await q() } catch { return cached } }',
      'export async function d(): Promise<unknown> { try { return await q() } catch { return [1] } }',
      'export async function e(): Promise<boolean> { try { await q(); return true } catch { return false } }',
      "export async function m(): Promise<string> { try { return await q() } catch { return 'Invite the bot first, then retry.' } }",
      'export async function f(): Promise<unknown> { try { return run(async () => await q()) } catch { return [] } }',
    ].join('\n'))).toEqual([]);
  });

  it('reports a promise .catch handler that ignores the error and yields a default', async () => {
    expect(await dropped([
      'export const a = () => load().catch(() => []);',
      'export const b = () => fetch(u).then((r) => r.json()).catch((err) => null);',
      'export const c = () => api.get(u).catch(function () { return {}; });',
      'export const d = () => load().then((r) => r.rows, () => []);',
    ].join('\n'))).toEqual(['1:[]:load(…)', '2:null:fetch(…)', '3:{}:api.get(…)', '4:[]:load(…)']);
  });

  it('reports `undefined` as a default when the result is read', async () => {
    expect(await dropped([
      'export async function a() { const bound = await lookup(id).catch(() => undefined); return bound?.title; }',
      'export async function b() { return Promise.all([link().catch(() => undefined), other()]); }',
      'export async function c() { const old = load().catch(() => undefined); await old; return old; }',
    ].join('\n'))).toEqual(['1:undefined:lookup(…)', '2:undefined:link(…)', '3:undefined:load(…)']);
  });

  it('does not report a .catch that uses the error, yields a non-default, falls back from a body parse, or whose result is discarded', async () => {
    expect(await dropped([
      'export const a = () => load().catch((e) => fallback(e));',
      'export const b = () => load().catch((e) => { log(e); return []; });',
      'export const c = () => load().catch(() => cached);',
      'export const d = () => load().catch(() => false);',
      'export const f = () => load().catch(() => {});',
      'export const g = () => load().catch(handle);',
      'export async function h() { await db.delete(t).catch(() => undefined); }',
      'export async function h2() { await notify(u).catch(() => null); }',
      'export function h3() { void track(e).catch(() => []); }',
      'export function h4() { (sync().catch(() => undefined)); }',
      'export async function h5() { const old = load().catch(() => undefined); go(); await old; }',
      'export const i = () => res.json().catch(() => ({}));',
      'export const j = () => res.text().catch(() => null);',
      'export const k = () => load().then(() => []);',
      'export const l = () => load().then(ok, (e) => report(e));',
    ].join('\n'))).toEqual([]);
  });

  it('the rule reports each as a dropped-error finding on the return line', () => {
    const findings = detectDroppedErrors([{ file: 'a.ts', line: 2, column: 33, value: '[]', io: 'await' }]);
    expect(findings.map((f) => f.ruleId)).toEqual(['dropped-error']);
    expect(findings[0].line).toBe(2);
  });
});
