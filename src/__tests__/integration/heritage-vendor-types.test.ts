/**
 * A class's `this.env` field type comes from its base class's declaration in a
 * declared vendor package (`extends WorkflowEntrypoint<Env>`), so a query on
 * `this.env.DB` is a database call. The package's `types` field may name the
 * declaration file or, as TypeScript allows, a directory holding `index.d.ts`;
 * both must reach the declaration.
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

const DTS = 'export abstract class WorkflowEntrypoint<Env = unknown> {\n  protected env: Env;\n}\n';
const FLOW = `import { WorkflowEntrypoint } from '@cloudflare/workers-types';
interface Env { DB: D1Database }
/** Flow. */
export class Flow extends WorkflowEntrypoint<Env> {
  /** Run. @param id - id. @returns rows. */
  async run(id: string) {
    return this.env.DB.prepare(\`SELECT * FROM users WHERE id = \${id}\`).all();
  }
}
`;

/**
 * Audit a Workers project whose vendor package's `types` field is `types`.
 * @param types - The vendor package's `types` field.
 * @returns The rule ids and lines found in src/flow.ts.
 */
async function flowFindings(types: string): Promise<string[]> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ca-heritage-')));
  dirs.push(dir);
  const pkg = join(dir, 'node_modules/@cloudflare/workers-types');
  mkdirSync(join(pkg, 'dist'), { recursive: true });
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'w', type: 'module', devDependencies: { '@cloudflare/workers-types': '1.0.0' } }));
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@cloudflare/workers-types', version: '1.0.0', types }));
  writeFileSync(join(pkg, 'dist/index.d.ts'), DTS);
  writeFileSync(join(dir, 'src/flow.ts'), FLOW);
  const result = await runAudit({ projectRoot: dir, includePaths: ['src/**'] } as never);
  return Object.values((result as { analyzerResults?: Record<string, { violations?: Violation[] }> }).analyzerResults ?? {})
    .flatMap((a) => a.violations ?? [])
    .filter((v) => v.file.endsWith('src/flow.ts') && v.rule === 'sql-injection-risk')
    .map((v) => `${v.rule}@${v.line}`);
}

describe('base-class field types from a vendor declaration', () => {
  it('reads the declaration when `types` names the file', async () => {
    expect(await flowFindings('dist/index.d.ts')).toEqual(['sql-injection-risk@7']);
  });

  it('reads the directory\'s index.d.ts when `types` names a directory', async () => {
    expect(await flowFindings('dist')).toEqual(['sql-injection-risk@7']);
  });

  it('reads `<path>.d.ts` when `types` omits the extension', async () => {
    expect(await flowFindings('dist/index')).toEqual(['sql-injection-risk@7']);
  });
});
