/**
 * An invariant's `id` is the project's own name for it. A project that names
 * an invariant after a built-in rule (`function-size`, say) still gets the
 * invariant's finding: the runner never drops a finding because its rule ID
 * matches a built-in one.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { auditFiles } from '../../../test/hermetic/audit.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

/** A project with one import-ban invariant whose id is `id`, which `src/util.ts` breaks. */
function project(id: string): Record<string, string> {
  return {
    '.codeauditor.json': JSON.stringify({
      rules: [{ id, kind: 'import-ban', severity: 'severe', module: 'lodash', message: 'Use the standard library' }],
    }),
    'src/util.ts': "import _ from 'lodash';\n\n/** Doubles. */\nexport const double = (n: number): number => _.multiply(n, 2);\n",
  };
}

describe('an invariant named like a built-in rule', () => {
  it('reports the invariant finding under its own id', async () => {
    const own = await auditFiles(project('no-lodash'));
    expect(own.findings('no-lodash').map((v) => v.file)).toEqual(['src/util.ts']);

    const shared = await auditFiles(project('function-size'));
    const invariantFindings = shared.findings('function-size').filter((v) => v.analyzer === 'invariants');
    expect(invariantFindings.map((v) => v.file)).toEqual(['src/util.ts']);
  }, 60_000);
});
