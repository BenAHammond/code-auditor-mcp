/**
 * specs/corpus-precision.json — what the docs site's "How precise is it?"
 * page renders — is exactly what scripts/build-precision-ledger.mjs derives
 * from specs/corpus-baselines.md, and never names a private corpus.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
// @ts-expect-error — a plain ESM script with no type declarations.
import { PRIVATE_CORPUS_NAMES, buildPrecisionLedger, serialize } from '../../scripts/build-precision-ledger.mjs';

const root = path.resolve(__dirname, '..', '..');
const read = (rel: string): string => readFileSync(path.join(root, rel), 'utf-8');

describe('the precision ledger', () => {
  it('is current with specs/corpus-baselines.md (regenerate: node scripts/build-precision-ledger.mjs)', () => {
    expect(serialize(buildPrecisionLedger(read('specs/corpus-baselines.md')))).toBe(read('specs/corpus-precision.json'));
  });

  it('names no private corpus', () => {
    const text = read('specs/corpus-precision.json').toLowerCase();
    for (const name of PRIVATE_CORPUS_NAMES as string[]) expect(text).not.toContain(name);
  });

  it('refuses to generate when a private corpus name would survive', () => {
    const markdown = [
      '## Release 5.5.0 — re-measure (2026-12-08)',
      '',
      '| corpus | files | findings |',
      '| --- | --- | --- |',
      '| knex | 1 | 2 |',
      '',
      '**A — a cause seen only on hhra-org**',
      '',
      '## Release 5.6.1 — re-measure (2026-12-14)',
      '',
    ].join('\n');
    expect(() => buildPrecisionLedger(markdown)).toThrow(/private corpus name/);
  });

  it('keeps public rows only, and joins a cause title that wraps lines', () => {
    const markdown = [
      '## Release 5.5.0 — re-measure (2026-12-08)',
      '',
      '| corpus | analyzer::rule | Δ | cause |',
      '| --- | --- | --- | --- |',
      '| knex | dry::x | −3 | A |',
      '| some-private-app | dry::x | −9 | A |',
      '',
      '**A — a cause title that',
      'wraps onto the next line** and then its body.',
      '',
      '## Release 5.6.1 — re-measure (2026-12-14)',
      '',
    ].join('\n');
    const ledger = buildPrecisionLedger(markdown);
    expect(ledger.sections[0].tables[0].rows).toEqual([['knex', 'dry::x', '−3', 'A']]);
    expect(ledger.sections[0].causes).toEqual([{ key: 'A', title: 'a cause title that wraps onto the next line' }]);
  });
});
