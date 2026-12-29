/**
 * A Workers handler's `env: Env` resolves through an ambient declaration file
 * (wrangler's worker-configuration.d.ts) only when that file is a global script:
 * a top-level export or import makes it a module, whose `Env` is module-scoped.
 * An `export` inside `declare module 'x' {}` or a namespace belongs to that
 * module or namespace, not to the file, so it leaves the file a script; what a
 * module's `declare global {}` declares is global all the same.
 * Hermetic: in-memory project.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAudit } from '../../auditRunner.js';
import { initializeLanguages } from '../../languages/index.js';
import { initParsers } from '../../languages/tree-sitter/parser.js';

type Violation = { rule?: string; file: string; line: number };
const dirs: string[] = [];
beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const HANDLER = `/** The worker. */
export default {
  /** Fetch. @param request - req. @param env - bindings. @returns rows. */
  async fetch(request: Request, env: Env) {
    const id = new URL(request.url).searchParams.get('id');
    return Response.json(await env.DB.prepare(\`SELECT * FROM users WHERE id = \${id}\`).all());
  },
};
`;
const ENV = 'interface Env {\n  DB: D1Database;\n}\n';

/**
 * Audit a Workers project whose worker-configuration.d.ts is `ENV` plus `extra`.
 * @param extra - What the declaration file holds beside `interface Env`.
 * @returns Whether src/index.ts's interpolated query is reported as SQL injection.
 */
async function injectionFound(extra: string): Promise<boolean> {
  return handlerInjection({ 'worker-configuration.d.ts': `${ENV}${extra}` });
}

/**
 * Audit the handler (src/index.ts) beside the given declaration files.
 * @returns Whether the handler's `env.DB` query reports SQL injection.
 */
async function handlerInjection(files: Record<string, string>): Promise<boolean> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-ambient-')));
  dirs.push(dir);
  mkdirSync(join(dir, 'src'));
  // The workers types make `D1Database` a database handle.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'w', type: 'module', devDependencies: { '@cloudflare/workers-types': '4.0.0' } }));
  for (const [rel, content] of Object.entries(files)) writeFileSync(join(dir, rel), content);
  writeFileSync(join(dir, 'src/index.ts'), HANDLER);
  const result = await runAudit({ projectRoot: dir } as never);
  return Object.values((result as { analyzerResults?: Record<string, { violations?: Violation[] }> }).analyzerResults ?? {})
    .flatMap((a) => a.violations ?? [])
    .some((v) => v.file.endsWith('src/index.ts') && v.rule === 'sql-injection-risk');
}

describe('an ambient declaration file', () => {
  it.each([
    ['nothing else', ''],
    ['a declare module with exports', "declare module 'cloudflare:workers' {\n  export function waitUntil(p: Promise<unknown>): void;\n  export default function init(): void;\n  export abstract class Entry {}\n}\n"],
    ['a declare namespace with exports', 'declare namespace Cloudflare {\n  export function helper(): void;\n  export const version: string;\n}\n'],
  ])('is a script with %s: Env is ambient and the query is a database call', async (_label, extra) => {
    expect(await injectionFound(extra)).toBe(true);
  }, 60_000);

  // `declare global {}` declares globals even in a module: wrangler-style augmentation files.
  it.each([
    ['export {}', 'export {};\n'],
    ['an import', "import type { Fetcher } from '@cloudflare/workers-types';\n"],
  ])('is a module with %s whose declare global Env is still ambient', async (_label, marker) => {
    expect(await handlerInjection({ 'src/env.d.ts': `${marker}declare global {\n  interface Env {\n    DB: D1Database;\n  }\n}\n` })).toBe(true);
  }, 60_000);

  it("is a module whose declare module 'x' { global {} } Env is still ambient", async () => {
    expect(await handlerInjection({ 'src/env.d.ts': "export {};\ndeclare module 'x' {\n  global {\n    interface Env {\n      DB: D1Database;\n    }\n  }\n}\n" })).toBe(true);
  }, 60_000);

  it.each([
    ['export const', 'export const version = 1;\n'],
    ['export =', 'declare const bindings: Env;\nexport = bindings;\n'],
    ['export import', 'declare namespace Lib {\n  const v: number;\n}\nexport import V = Lib.v;\n'],
    ['export module', 'export module Mod {}\n'],
    // No name, but a module all the same.
    ['export {}', 'export {};\n'],
    ['a type-only import', "import type { Fetcher } from '@cloudflare/workers-types';\n"],
  ])('is a module with %s: its Env is not ambient', async (_label, extra) => {
    expect(await injectionFound(extra)).toBe(false);
  }, 60_000);
});

// Global declarations of one name merge across files, as TypeScript merges them.
describe('a global Env declared in two files', () => {
  const DB_FIELD = 'DB: D1Database';
  const script = (field: string) => `interface Env {\n  ${field};\n}\n`;
  const augment = (field: string) => `export {};\ndeclare global {\n  interface Env {\n    ${field};\n  }\n}\n`;
  it.each([
    ['the wrangler script holds DB, a module augments SECRET', { 'worker-configuration.d.ts': script(DB_FIELD), 'src/env.d.ts': augment('SECRET: string') }],
    ['the same, the module sorting first', { 'src/z-worker.d.ts': script(DB_FIELD), 'src/a-env.d.ts': augment('SECRET: string') }],
    ['a script holds KV, a module augments DB', { 'src/a-worker.d.ts': script('KV: KVNamespace'), 'src/z-env.d.ts': augment(DB_FIELD) }],
  ])('merges both: %s', async (_label, files) => {
    expect(await handlerInjection(files)).toBe(true);
  }, 60_000);

  // Only `declare global` is global in a module: a same-named interface beside it stays local.
  it.each([
    ['a module-scoped interface Env', "export {};\ninterface Env {\n  DB: D1Database;\n}\ndeclare global {\n  interface Env {\n    KV: KVNamespace;\n  }\n}\n"],
    ["a declare module 'x' interface Env", "export {};\ndeclare module 'cloudflare:workers' {\n  interface Env {\n    DB: D1Database;\n  }\n}\ndeclare global {\n  interface Env {\n    KV: KVNamespace;\n  }\n}\n"],
  ])('keeps the fields of %s out of the global Env', async (_label, content) => {
    expect(await handlerInjection({ 'src/env.ts': content })).toBe(false);
  }, 60_000);

});
