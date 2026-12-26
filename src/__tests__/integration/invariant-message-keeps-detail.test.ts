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
};

/** Each configured rule's finding messages, keyed by rule id. */
async function messages(withMessage: boolean): Promise<Record<string, string[]>> {
  const rules = [
    { id: 'raw-spacing', kind: 'no-raw-values', severity: 'severe', properties: ['padding-top'], message: 'Use spacing tokens' },
    { id: 'no-lodash', kind: 'import-ban', severity: 'severe', module: 'lodash', message: 'Use the standard library' },
  ].map(({ message, ...r }) => (withMessage ? { ...r, message } : r));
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
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('an invariant finding keeps what the rule located', () => {
  it('a configured message leads and the detail follows', async () => {
    expect(await messages(true)).toEqual({
      'raw-spacing': ['Use spacing tokens (CSS property "padding-top" has raw value "8px" — use a design token)'],
      'no-lodash': ['Use the standard library (Import of banned module "lodash")'],
    });
  });

  it('with no message the detail stands alone', async () => {
    expect(await messages(false)).toEqual({
      'raw-spacing': ['CSS property "padding-top" has raw value "8px" — use a design token'],
      'no-lodash': ['Import of banned module "lodash"'],
    });
  });
});
