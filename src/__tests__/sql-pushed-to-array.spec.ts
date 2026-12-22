/**
 * SQL text handed to a method of a local array (or another literal-bound or
 * built-in value) is text the code builds, not a statement it sends: a seed
 * script that collects `INSERT …` lines into a `string[]` and writes them to a
 * file writes no table. A field-reached handle (`this.db.prepare`) keeps its
 * admission. Real source through the phase model; the `it` names are the
 * card's criteria.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { initializeLanguages } from '../languages/index.js';
import { initParsers } from '../languages/tree-sitter/parser.js';
import { runPhaseModelOverFiles } from '../phase/phaseModel.js';

const ROOT = '/repo';
const RULES = new Set(['cross-domain/written-never-read']);

/** A better-sqlite3 module that really reads `other`, so the corpus has DB work. */
const READER = [
  "import Database from 'better-sqlite3';",
  "const db = new Database('app.db');",
  "export const count = () => db.prepare('SELECT 1 FROM other').get();",
  '',
].join('\n');

/** The tables written-never-read names when `content` sits beside READER. */
async function neverRead(content: string): Promise<string[]> {
  const files = [
    { path: `${ROOT}/src/reader.ts`, content: READER },
    { path: `${ROOT}/src/seed.ts`, content },
  ];
  const { findings } = await runPhaseModelOverFiles(files, new Map(), { projectRoot: ROOT, enabledRules: RULES, sqlDialect: 'sqlite' });
  return findings.map((f) => (/Table '([^']+)'/.exec(f.message) ?? [])[1]).sort();
}

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
});

describe('SQL handed to a literal-bound value is not a table access', () => {
  it('SQL pushed to a local array is no table access', async () => {
    const content = [
      'export function seedLines(ids: number[]): string {',
      '  const lines: string[] = [];',
      '  for (const id of ids) lines.push(`INSERT INTO seeds (id) VALUES (${id});`);',
      "  lines.push('INSERT INTO seeds (id) VALUES (1);');",
      "  return lines.join('\\n');",
      '}',
      '',
    ].join('\n');
    expect(await neverRead(content)).toEqual([]);
  });

  it('SQL kept in a built-in Set is no table access', async () => {
    const content = [
      'const seen = new Set<string>();',
      "export const remember = () => seen.add('INSERT INTO seeds (id) VALUES (1)');",
      '',
    ].join('\n');
    expect(await neverRead(content)).toEqual([]);
  });

  it('a field-reached handle is still a write', async () => {
    const content = [
      "import Database from 'better-sqlite3';",
      'export class Seeder {',
      "  private db = new Database('app.db');",
      '  seed(): void {',
      "    this.db.prepare('INSERT INTO seeds (id) VALUES (1)').run();",
      '  }',
      '}',
      '',
    ].join('\n');
    expect(await neverRead(content)).toEqual(['seeds']);
  });
});
