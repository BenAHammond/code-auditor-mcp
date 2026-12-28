/**
 * A naming invariant judges what a file exports through `export { … }`
 * clauses as it judges `export function`: a clause-exported name is checked,
 * `export { Panel as default }` is Panel's default export (not a symbol named
 * `default`), and a barrel's re-exports (`export { Button } from`, `export *`)
 * are judged where they are declared, not again in the barrel (helper_y,
 * declared outside the rule's path, is never the UI's to name), while a name
 * only the barrel gives (`helper_y as helperZ`, `* as utils`) is judged there.
 * A kind-scoped rule sees a function exported through a clause as a function.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';
import { allViolations } from '../../types.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const FILES: Record<string, string> = {
  'src/ui/index.ts': "export { Button } from './Button.js';\nexport * from './Card.js';\nexport { helper_y } from '../lib/util.js';\nexport { helper_y as helperZ } from '../lib/util.js';\nexport * as utils from '../lib/util.js';\n",
  'src/lib/counter.ts': '/** Counts. */\nfunction counter(): number {\n  return 1;\n}\nexport { counter };\n',
  'src/lib/util.ts': '/** A helper outside the UI. */\nexport const helper_y = 2;\n',
  'src/ui/Button.ts': '/** A button. */\nexport function Button(): null {\n  return null;\n}\n',
  'src/ui/Card.ts': '/** A card. */\nexport function Card(): null {\n  return null;\n}\n',
  'src/ui/Panel.ts': '/** A panel. */\nfunction Panel(): null {\n  return null;\n}\nconst helper_x = 1;\nexport { Panel as default, helper_x };\n',
};

const RULE = { id: 'pascal-ui', kind: 'naming', severity: 'severe', path: 'src/ui/**', exports: '^[A-Z][a-zA-Z0-9]*$' };
/** Scoped to functions: a function exported through a clause is one. */
const FN_RULE = { id: 'fn-prefix', kind: 'naming', severity: 'severe', path: 'src/lib/**', exports: '^(get|make)[A-Z]', exportKinds: ['function'] };

describe('a naming invariant over export clauses', () => {
  it('judges a clause-exported name once, where it is declared, and an aliased default by its own name', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ca-inv-clause-'));
    try {
      await writeFile(join(dir, '.codeauditor.json'), JSON.stringify({ rules: [RULE, FN_RULE] }));
      for (const [rel, text] of Object.entries(FILES)) {
        await mkdir(join(dir, rel, '..'), { recursive: true });
        await writeFile(join(dir, rel), text);
      }
      const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
      const found = allViolations(result).filter((v) => v.rule === RULE.id || v.rule === FN_RULE.id).map((v) => `${v.file.replace(`${dir}/`, '')}: ${v.message}`).sort();
      expect(found).toEqual([
        'src/lib/counter.ts: Exported symbol "counter" does not match naming convention "^(get|make)[A-Z]"',
        'src/ui/Panel.ts: Exported symbol "helper_x" does not match naming convention "^[A-Z][a-zA-Z0-9]*$"',
        // Names only the barrel gives: judged there.
        'src/ui/index.ts: Exported symbol "helperZ" does not match naming convention "^[A-Z][a-zA-Z0-9]*$"',
        'src/ui/index.ts: Exported symbol "utils" does not match naming convention "^[A-Z][a-zA-Z0-9]*$"',
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
