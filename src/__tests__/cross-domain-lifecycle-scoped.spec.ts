/**
 * `read-never-written` / `written-never-read` on a scoped (changed/files/git) run.
 *
 * Both rules claim an absence across the whole repository — no file writes this
 * table / no file reads it. A scoped run's `schema-usage` fact holds only the
 * scoped files' usages, so a table read in scope and written only outside it
 * looked write-less and was reported `read-never-written` at severe (gating).
 * Reproduced in the field on code-auditor's own diff (`conventions`,
 * `hotspot_scores`, `coverage_data`, `graph_cache`) and in mcp-task-board
 * (`src/task/proceed.ts:231`).
 *
 * Pinned here, through the real phase model (`runPhaseModelOverFiles`, so the
 * `PhaseInfra.scoped` → `AnalysisContext.scoped` threading is exercised):
 *   1. Writer outside scope — a table read in a scoped file and written only
 *      outside the scope: no read-never-written finding names it.
 *   2. Partial view said — the scoped run emits a non-gating
 *      `partial-table-lifecycle` coverage diagnostic for the table saying the
 *      writer view was partial, and reports no absence of writes.
 *   3. Genuine read-only table still reported — on a whole-repository run a table
 *      read but written nowhere is still reported read-never-written (and a table
 *      whose writer is in the corpus is not).
 * Plus the mirror rule, `written-never-read`, which had the identical defect.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { runPhaseModelOverFiles } from '../phase/phaseModel.js';
import type { InputFile } from '../phase/types.js';

const ROOT = '/repo';
const READER = `${ROOT}/src/reader.ts`;
const WRITER = `${ROOT}/src/writer.ts`;
const ORPHAN_READER = `${ROOT}/src/orphanReader.ts`;
const LOGGER = `${ROOT}/src/logger.ts`;
const LOG_READER = `${ROOT}/src/logReader.ts`;

const header = `import Database from 'better-sqlite3';\nconst db = new Database(':memory:');\n`;

/** Reads `conventions` — its only writer is `writer.ts`. */
const reader: InputFile = {
  path: READER,
  content: `${header}export function listConventions() {\n  return db.prepare('SELECT id, name FROM conventions').all();\n}\n`,
};
/** The sole writer of `conventions`. */
const writer: InputFile = {
  path: WRITER,
  content: `${header}export function saveConvention(name: string) {\n  db.prepare('INSERT INTO conventions (name) VALUES (?)').run(name);\n}\n`,
};
/** Reads `ghost_rows`, which nothing in the repository writes. */
const orphanReader: InputFile = {
  path: ORPHAN_READER,
  content: `${header}export function listGhosts() {\n  return db.prepare('SELECT id FROM ghost_rows').all();\n}\n`,
};
/** Writes `audit_trail` — its only reader is `logReader.ts`. */
const logger: InputFile = {
  path: LOGGER,
  content: `${header}export function record(msg: string) {\n  db.prepare('INSERT INTO audit_trail (msg) VALUES (?)').run(msg);\n}\n`,
};
/** The sole reader of `audit_trail`. */
const logReader: InputFile = {
  path: LOG_READER,
  content: `${header}export function readTrail() {\n  return db.prepare('SELECT msg FROM audit_trail').all();\n}\n`,
};

const RULES = new Set(['cross-domain/read-never-written', 'cross-domain/written-never-read']);

async function run(files: InputFile[], scoped: boolean) {
  return runPhaseModelOverFiles(files, new Map(), { projectRoot: ROOT, scoped, enabledRules: RULES });
}

const named = (findings: readonly { ruleId: string; message: string }[], rule: string, table: string) =>
  findings.filter((f) => f.ruleId === rule && f.message.includes(`'${table}'`));

describe('cross-domain lifecycle rules — scoped runs read a partial table-usage view', () => {
  beforeAll(async () => {
    initializeLanguages();
    await initParsers();
  });

  it('Writer outside scope: no read-never-written finding names a table whose writer lies outside the scope', async () => {
    const { findings } = await run([reader], true);
    expect(named(findings, 'cross-domain/read-never-written', 'conventions')).toEqual([]);
  });

  it('Partial view said: the scoped run says its writer view was partial instead of reporting an absence of writes', async () => {
    const { findings, diagnostics } = await run([reader], true);
    expect(findings.filter((f) => f.ruleId === 'cross-domain/read-never-written')).toEqual([]);
    const d = diagnostics.filter((x) => x.kind === 'partial-table-lifecycle' && x.message.includes("'conventions'"));
    expect(d).toHaveLength(1);
    expect(d[0].analyzerName).toBe('cross-domain');
    expect(d[0].file).toBe(READER);
    expect(d[0].message).toContain('scoped run');
    expect(d[0].message).toContain("view of the table's writers is partial");
  });

  it('Genuine read-only table still reported: a whole-repository run reports a table read but written nowhere', async () => {
    const { findings, diagnostics } = await run([reader, writer, orphanReader], false);
    expect(named(findings, 'cross-domain/read-never-written', 'ghost_rows')).toHaveLength(1);
    expect(named(findings, 'cross-domain/read-never-written', 'ghost_rows')[0].severity).toBe('severe');
    // The table whose writer is in the corpus is clean — proof the write side resolves.
    expect(named(findings, 'cross-domain/read-never-written', 'conventions')).toEqual([]);
    expect(diagnostics.filter((x) => x.kind === 'partial-table-lifecycle')).toEqual([]);
  });

  it('mirror rule: written-never-read is withheld on a scoped run whose reader lies outside the scope', async () => {
    const scoped = await run([logger], true);
    expect(named(scoped.findings, 'cross-domain/written-never-read', 'audit_trail')).toEqual([]);
    const d = scoped.diagnostics.filter((x) => x.kind === 'partial-table-lifecycle' && x.message.includes("'audit_trail'"));
    expect(d).toHaveLength(1);
    expect(d[0].message).toContain("view of the table's readers is partial");

    // Whole repository: still fires when nothing reads the table, clean once the reader is in.
    const alone = await run([logger], false);
    expect(named(alone.findings, 'cross-domain/written-never-read', 'audit_trail')).toHaveLength(1);
    const whole = await run([logger, logReader], false);
    expect(named(whole.findings, 'cross-domain/written-never-read', 'audit_trail')).toEqual([]);
  });
});
