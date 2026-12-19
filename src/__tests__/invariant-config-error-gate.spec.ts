/**
 * An invalid `.codeauditor.json` rule fails the run loudly (exit 1, the
 * broken-tool code, naming the rule and the bad field) instead of passing as
 * a clean run with the project's rules silently not enforced.
 *
 * Hermetic: the CLI runs in-process on an in-memory project.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runCliInProcess } from '../../test/hermetic/cli.js';
import { configErrorFailure } from '../configErrorGate.js';

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A project with one lowercase export in src/common/ and the given rules. */
function project(rules: unknown[]): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ca-config-gate-')));
  dirs.push(dir);
  mkdirSync(path.join(dir, 'src', 'common'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'common', 'a.ts'), 'import _ from "lodash";\nexport function lowerName(): number {\n  return _.size([]);\n}\n');
  writeFileSync(path.join(dir, '.codeauditor.json'), JSON.stringify({ rules }, null, 2));
  return dir;
}

const env = { CODE_AUDITOR_TELEMETRY: '0' };
const COMMON_GLOB = 'src/common/*';

const NAMING_NO_PATH = { id: 'pascal-common', kind: 'naming', severity: 'critical', message: 'Use PascalCase', exports: '^[A-Z][a-zA-Z0-9]*$' };
const BAN_OBJECT_EXCEPT = { id: 'no-lodash', kind: 'import-ban', severity: 'critical', message: 'no lodash', module: 'lodash', except: [{ source: 'src/common', form: 'default' }] };
const NAMING_UNKNOWN_KEYS = { id: 'pascal-paths', kind: 'naming', severity: 'critical', message: 'm', path: COMMON_GLOB, exports: '^[A-Z]', paths: [COMMON_GLOB] };
const NAMING_VALID = { id: 'pascal-ok', kind: 'naming', severity: 'critical', message: 'Use PascalCase', path: COMMON_GLOB, exports: '^[A-Z][a-zA-Z0-9]*$' };

describe('an invalid rule fails the audit loudly', () => {
  it.each([
    ['naming without path', NAMING_NO_PATH, 'pascal-common', 'path'],
    ['import-ban with an object in except', BAN_OBJECT_EXCEPT, 'no-lodash', 'except'],
    ['a key the kind does not define', NAMING_UNKNOWN_KEYS, 'pascal-paths', 'paths'],
  ])('audit: %s exits 1 naming the rule and the field', async (_label, rule, id, field) => {
    const dir = project([rule]);
    const result = await runCliInProcess(['audit', '--path', dir, '--format', 'json', '--output', path.join(dir, 'out')], { cwd: dir, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('Config error: .codeauditor.json');
    expect(result.stderr).toContain(id);
    expect(result.stderr).toContain(field);
  }, 60_000);

  it('changed --json: an invalid rule exits 1, not 0 and not the gating 2', async () => {
    const dir = project([NAMING_NO_PATH]);
    const result = await runCliInProcess(['changed', '--json', 'src/common/a.ts'], { cwd: dir, env });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('pascal-common');
  }, 60_000);

  it('a valid rule still runs and gates', async () => {
    const dir = project([NAMING_VALID]);
    const result = await runCliInProcess(['changed', '--json', 'src/common/a.ts'], { cwd: dir, env });
    expect(result.stderr).not.toContain('Config error');
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toContain('pascal-ok');
  }, 60_000);
});

describe('configErrorFailure', () => {
  it('passes a run with no config-error diagnostic', () => {
    expect(configErrorFailure([{ kind: 'zero-files' }])).toBeNull();
    expect(configErrorFailure([])).toBeNull();
  });

  it('lists every config error', () => {
    const failure = configErrorFailure([{ kind: 'config-error', message: 'Rule "a": bad' }, { kind: 'config-error', message: 'Rule "b": worse' }]);
    expect(failure?.exitCode).toBe(1);
    expect(failure?.message).toContain('2 invalid rule entries');
    expect(failure?.message).toContain('Rule "a": bad');
    expect(failure?.message).toContain('Rule "b": worse');
  });
});
