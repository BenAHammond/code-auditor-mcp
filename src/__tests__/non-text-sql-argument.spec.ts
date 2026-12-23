/**
 * An argument that can never be text (an array, a callback, a number) at a
 * wrapper's learned SQL position is not SQL, so it is not reported as an
 * unresolved query; an identifier there still is.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { auditLifecycle } from './helpers/lifecycleAudit.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
}, 30_000);

const FILES: Record<string, string> = {
  'package.json': JSON.stringify({
    name: 'non-text-sql-fixture',
    version: '1.0.0',
    type: 'module',
    devDependencies: { '@cloudflare/workers-types': '^4.0.0' },
  }),
  'src/rest.ts': [
    `async function q(sql: string, params: unknown[] = []) {`,
    `  const res = await fetch("https://api.cloudflare.com/client/v4/accounts/x/d1/database/y/query", {`,
    `    method: "POST",`,
    `    body: JSON.stringify({ sql, params }),`,
    `  });`,
    `  return res.json();`,
    `}`,
    `export async function batch() {`,
    `  return q(["SELECT id FROM t_a", "SELECT id FROM t_b"]);`,
    `}`,
    `export async function lazy() {`,
    `  return q(() => "SELECT id FROM t_c");`,
    `}`,
    `export async function unknownText(text: string) {`,
    `  const built = text.trim();`,
    `  return q(built);`,
    `}`,
    ``,
  ].join('\n'),
};

let unresolved: { file: string; line: number; identifier: string }[] = [];

beforeAll(async () => {
  ({ unresolved } = await auditLifecycle(FILES, 'ca-non-text-sql-'));
}, 120_000);

describe('a non-text argument at a wrapper SQL position', () => {
  it('an array or a callback there is not reported as unresolved SQL', () => {
    const lines = unresolved.filter((d) => d.file === 'src/rest.ts').map((d) => d.line);
    expect(lines).not.toContain(9);
    expect(lines).not.toContain(12);
  });

  it('an unreadable identifier there is still reported (non-vacuous)', () => {
    expect(unresolved.filter((d) => d.file === 'src/rest.ts').map((d) => d.line)).toContain(16);
  });
});
