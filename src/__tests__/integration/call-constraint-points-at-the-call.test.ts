/**
 * A call-constraint finding points at the call it judges, not at line 1 of
 * the caller's file: the function row's call sites carry each call's line.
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

/** `runQuery` is imported on line 1, `Page` declared on line 4, the call made on line 5. */
const FILES: Record<string, string> = {
  'src/db.ts': '/** Runs a query. */\nexport function runQuery(sql: string): string {\n  return sql;\n}\n',
  'src/ui/Page.tsx': "import { runQuery } from '../db.js';\n\n/** A page. */\nexport function Page() {\n  runQuery('select 1');\n  return <p>x</p>;\n}\n",
};

/** The rule's findings as `file:line`. */
async function locations(rule: Record<string, unknown>): Promise<string[]> {
  const dir = await mkdtemp(join(tmpdir(), 'ca-call-line-'));
  try {
    await writeFile(join(dir, '.codeauditor.json'), JSON.stringify({ rules: [rule] }));
    for (const [rel, text] of Object.entries(FILES)) {
      await mkdir(join(dir, rel, '..'), { recursive: true });
      await writeFile(join(dir, rel), text);
    }
    const result = await runAudit({ projectRoot: dir, indexFunctions: false, scope: 'all' });
    return [...new Set(Object.values(result.analyzerResults ?? {})
      .flatMap((a) => a.violations ?? [])
      .filter((v) => v.rule === rule.id)
      .map((v) => `${v.file.replace(`${dir}/`, '')}:${v.line}`))];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('a call-constraint finding points at the call', () => {
  it('allowFrom: a caller outside the allow-list is reported on its call line', async () => {
    expect(await locations({ id: 'query-in-api', kind: 'call-constraint', severity: 'severe', callee: 'runQuery', allowFrom: ['src/api/**'] }))
      .toEqual(['src/ui/Page.tsx:5']);
  });

  it('denyFrom: a denied caller is reported on its call line', async () => {
    expect(await locations({ id: 'no-query-in-ui', kind: 'call-constraint', severity: 'severe', callee: 'runQuery', denyFrom: ['src/ui/**'] }))
      .toEqual(['src/ui/Page.tsx:5']);
  });
});
