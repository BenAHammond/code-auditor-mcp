/**
 * unreferenced-module's resolution: the rule cannot read excluded files
 * (tests, specs), so it tells the agent what to do for each thing a search of
 * them can find. A module only tests import is either dead production code
 * (its own test is the only importer) or test support (several tests import
 * it), and the two need opposite actions.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { parseOne } from './parseFile.js';
import { fileProducerFor, CORPUS_PRODUCERS } from './producers.js';
import { unreferencedModuleRule } from './rules/unreferencedModule.js';
import type { FileImportsFact } from '../facts/imports.js';

const MAIN = { path: '/proj/src/main.ts', content: "import { run } from './run';\nrun();\n" };
const RUN = { path: '/proj/src/run.ts', content: 'export function run(): void {}\n' };
const FIXTURE = { path: '/proj/src/domain/test-fixtures.ts', content: 'export const order = { id: 1 };\n' };

/** The resolution summary the rule gives for the fixture module. */
async function remedy(): Promise<string> {
  const producer = fileProducerFor('file-imports', 'typescript');
  if (!producer) throw new Error('no file-imports producer for typescript');
  const facts: FileImportsFact[] = [];
  for (const f of [MAIN, RUN, FIXTURE]) {
    const parsed = await parseOne(f);
    if (!parsed) throw new Error(`could not parse ${f.path}`);
    facts.push(...(producer.process(parsed) as FileImportsFact[]));
  }
  const reachability = CORPUS_PRODUCERS['reachability'].process({ 'file-imports': facts }, { packageEntryPoints: [] });
  const findings = unreferencedModuleRule.analyze({ projectRoot: '/proj', facts: { 'file-imports': facts, reachability }, formats: ['typescript'], thresholds: {} });
  const finding = findings.find((f) => f.file === FIXTURE.path);
  if (!finding?.resolution) throw new Error('the fixture module was not reported with a resolution');
  return finding.resolution.summary;
}

describe('unreferenced-module: resolution by what the excluded files hold', () => {
  beforeAll(async () => { initializeLanguages(); await initParsers(); });

  it('tells the agent to search the excluded files first', async () => {
    expect(await remedy()).toMatch(/^Search the excluded files/);
  });

  it('nothing imports it: delete it', async () => {
    expect(await remedy()).toContain('if nothing imports it, delete it');
  });

  it('only its own test imports it: delete it with that test', async () => {
    expect(await remedy()).toContain('if only its own test imports it, delete it together with that test');
  });

  it('several tests import it: keep it as test support, never delete', async () => {
    const text = await remedy();
    const clause = text.slice(text.indexOf('if several tests or specs import it'), text.indexOf('If production code'));
    expect(clause).toContain('test support');
    expect(clause).toContain('keep it');
    expect(clause).toMatch(/move it to where those tests live/);
    expect(clause).toContain('excludePaths');
    expect(clause).toContain('dismiss');
    expect(clause).not.toMatch(/\bdelete\b/);
  });
});
