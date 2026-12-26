/**
 * An invariant rule's configured `message` is the project's remedy; the
 * finding keeps what the rule located (the module, the property and value)
 * after it, so the reader can tell what on the line to change. With no
 * message the detail stands alone.
 *
 * Integration suite — real runAudit() + WASM, on the in-memory overlay.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { initParsers, initializeLanguages } from '../../languages/index.js';
import { runAudit } from '../../auditRunner.js';

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

const FILES: Record<string, string> = {
  'src/a.css': '.a {\n  padding-top: 8px;\n}\n',
  'src/util.ts': "import _ from 'lodash';\n\n/** Doubles. */\nexport const double = (n: number): number => _.multiply(n, 2);\n",
  'src/db.ts': '/** Runs a query. */\nexport function runQuery(sql: string): string {\n  return sql;\n}\n',
  'src/ui/Page.tsx': "import { runQuery } from '../db.js';\n\n/** A page. */\nexport function Page() {\n  runQuery('select 1');\n  return <p style={{ color: 'red' }}>x</p>;\n}\n",
  'src/api/handlers.ts': '/** Lower-case export. */\nexport function handle_it(): void {\n  console.log(1);\n}\n',
};

/** One rule per invariant kind, each with the remedy text it is configured with. */
const RULES = [
  { id: 'no-lodash', kind: 'import-ban', severity: 'severe', module: 'lodash', message: 'Use the standard library' },
  { id: 'ui-no-db', kind: 'module-boundary', severity: 'severe', from: 'src/ui/**', to: 'src/db*', message: 'UI goes through the API' },
  { id: 'query-in-api', kind: 'call-constraint', severity: 'severe', callee: 'runQuery', allowFrom: ['src/api/**'], message: 'Only the API queries' },
  { id: 'camel-api', kind: 'naming', severity: 'severe', path: 'src/api/**', exports: '^[a-z][a-zA-Z0-9]*$', message: 'API exports are camelCase' },
  { id: 'no-console', kind: 'ast-pattern', severity: 'severe', pattern: 'console.log($$$)', message: 'Use the logger' },
  { id: 'css-only', kind: 'style-mechanism', severity: 'severe', allow: ['css'], message: 'Style in stylesheets' },
  { id: 'raw-spacing', kind: 'no-raw-values', severity: 'severe', properties: ['padding-top'], message: 'Use spacing tokens' },
];

/** Each configured rule's finding messages, keyed by rule id. */
async function messages(withMessage: boolean): Promise<Record<string, string[]>> {
  const rules = RULES.map(({ message, ...r }) => (withMessage ? { ...r, message } : r));
  const dir = await mkdtemp(join(tmpdir(), 'ca-inv-msg-'));
  try {
    await writeFile(join(dir, '.codeauditor.json'), JSON.stringify({ rules }));
    for (const [rel, text] of Object.entries(FILES)) {
      await mkdir(join(dir, rel, '..'), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    const out: Record<string, string[]> = {};
    for (const v of Object.values(result.analyzerResults ?? {}).flatMap((a) => a.violations ?? [])) {
      if (rules.some((r) => r.id === v.rule)) (out[v.rule] ??= []).push(v.message);
    }
    for (const k of Object.keys(out)) out[k] = [...new Set(out[k])].sort();
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** What each kind located in the fixture: the finding's message with no `message` configured. */
const DETAIL: Record<string, string> = {
  'no-lodash': 'Import of banned module "lodash"',
  'ui-no-db': 'File "src/ui/Page.tsx" imports "../db.js" which matches forbidden boundary "src/db*"',
  'query-in-api': 'Caller "Page" in "src/ui/Page.tsx" is not in the allow-list for callee "runQuery"',
  'camel-api': 'Exported symbol "handle_it" does not match naming convention "^[a-z][a-zA-Z0-9]*$"',
  'no-console': 'AST pattern matched: "console.log(1)"',
  'css-only': 'Style mechanism "inline" is not allowed (allowed: css)',
  'raw-spacing': 'CSS property "padding-top" has raw value "8px" — use a design token',
};

describe('an invariant finding keeps what the rule located, for every kind', () => {
  it('with no message the detail stands alone', async () => {
    expect(await messages(false)).toEqual(Object.fromEntries(Object.entries(DETAIL).map(([id, d]) => [id, [d]])));
  });

  it('a configured message leads and the detail follows', async () => {
    expect(await messages(true)).toEqual(
      Object.fromEntries(RULES.map((r) => [r.id, [`${r.message} (${DETAIL[r.id]})`]])),
    );
  });

  it('the no-raw-values remedy reads in full', async () => {
    expect((await messages(true))['raw-spacing']).toEqual([
      'Use spacing tokens (CSS property "padding-top" has raw value "8px" — use a design token)',
    ]);
  });
});
