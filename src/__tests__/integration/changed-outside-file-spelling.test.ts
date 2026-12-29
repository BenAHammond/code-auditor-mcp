/**
 * `changed --json` on a file outside the project spells it one way across every
 * finding. The invariant engine spelled such a file relative to the project
 * (`../outside/x.ts`) while every other analyzer spelled it absolute, so one
 * report named one file two ways, and fingerprints and dismissals keyed on the
 * spelling disagreed about which file a finding was in.
 */
import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { writeProject } from '../../../test/hermetic/audit.js';
import { runCliInProcess } from '../../../test/hermetic/cli.js';

describe('changed --json on a file outside the project', () => {
  it('gives an invariant finding and a built-in finding the same file string', async () => {
    const root = await writeProject({
      'package.json': '{"name":"p","type":"module","dependencies":{"lodash":"4"}}\n',
      '.codeauditor.json': JSON.stringify({ rules: [{ id: 'no-lodash', kind: 'import-ban', severity: 'high', module: 'lodash' }] }),
      'src/a.ts': '/** A. */\nexport const a = 1;\n',
    }, 'ca-outside-p-');
    const outside = await writeProject({
      'x.ts': "import _ from 'lodash';\n\nexport const picked = _.pick({ a: 1 }, 'a');\n",
    }, 'ca-outside-o-');
    const target = path.relative(root, path.join(outside, 'x.ts'));
    expect(target.startsWith('..')).toBe(true);

    const run = await runCliInProcess(['changed', '--json', '-p', root, target], { cwd: root, env: { CODE_AUDITOR_TELEMETRY: '0' } });
    const report = JSON.parse(run.stdout) as { violations: Array<{ rule: string; file: string }> };
    const forX = report.violations.filter((v) => v.file.endsWith('x.ts'));
    expect(forX.map((v) => v.rule)).toEqual(expect.arrayContaining(['no-lodash', 'value-documentation']));
    expect([...new Set(forX.map((v) => v.file))]).toEqual([path.join(outside, 'x.ts')]);
  }, 60_000);
});
