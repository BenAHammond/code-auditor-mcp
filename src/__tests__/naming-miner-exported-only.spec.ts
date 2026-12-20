/**
 * The naming miner counts only a module's exports: helpers nested inside an
 * exported component and unnamed JSX callbacks are not exports, so they do
 * not make a naming convention of their own. Checked on both paths that fill
 * the conventions table (`index sync` and a full audit).
 *
 * Hermetic: the CLI runs in-process on an in-memory project.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess } from '../../test/hermetic/cli.js';

const env = { CODE_AUDITOR_TELEMETRY: '0' };
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** 25 exported PascalCase components, each with two nested camelCase helpers and a render-prop callback. */
function project(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-naming-nested-')));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'package.json'), '{"name":"nested-fixture","type":"module","dependencies":{"react":"18.0.0"}}\n');
  mkdirSync(path.join(dir, 'src', 'forms'), { recursive: true });
  for (let i = 0; i < 25; i++) {
    writeFileSync(path.join(dir, 'src', 'forms', `Form${i}.tsx`), [
      `export function Form${i}({ items }: { items: string[] }) {`,
      `  function submitAction(value: string) {`,
      `    return value.trim();`,
      `  }`,
      `  function testAction() {`,
      `    return submitAction("x");`,
      `  }`,
      `  return <ul onClick={testAction}>{items.map((item) => (<li key={item}>{item}</li>))}</ul>;`,
      `}`,
      '',
    ].join('\n'));
  }
  return dir;
}

type Row = { domain: string; pattern?: string; directory?: string; support?: number };

/** Naming conventions listed for src/forms. */
async function formsNaming(dir: string): Promise<Row[]> {
  const result = await runCliInProcess(['conventions', 'list', '--json'], { cwd: dir, env });
  expect(result.exitCode, result.stderr).toBe(0);
  return (JSON.parse(result.stdout) as Row[]).filter((c) => c.domain === 'naming' && c.directory?.endsWith(path.join('src', 'forms')));
}

describe('naming conventions count exports only', () => {
  it('index sync: no camelCase convention from nested helpers; PascalCase rests on the 25 components', async () => {
    const dir = project();
    expect((await runCliInProcess(['index', 'sync'], { cwd: dir, env })).exitCode).toBe(0);
    const rows = await formsNaming(dir);
    expect(rows.map((r) => r.pattern), JSON.stringify(rows)).toEqual(['PascalCase']);
    expect(rows[0].support).toBe(25);
  }, 90_000);

  it('full audit: the same conventions', async () => {
    const dir = project();
    const audit = await runCliInProcess(['audit', '--path', dir, '--format', 'json', '--output', path.join(dir, 'out')], { cwd: dir, env });
    expect(audit.exitCode, audit.stderr).toBe(0);
    const rows = await formsNaming(dir);
    expect(rows.map((r) => r.pattern), JSON.stringify(rows)).toEqual(['PascalCase']);
    expect(rows[0].support).toBe(25);
  }, 90_000);
});
