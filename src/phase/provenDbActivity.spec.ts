/**
 * provenDbActivity: a DB-activity root is removed only when it is proven not a
 * database receiver.
 */
import { describe, it, expect } from 'vitest';
import { provenDbActivity } from './receiverConsumers.js';

const FILE = '/p/src/report.ts';
const bindings = new Map<string, any>([
  ['expect', { kind: 'import', source: 'vitest', importKind: 'named' }],
  ['db', { kind: 'import', source: 'better-sqlite3', importKind: 'default' }],
  ['parse', { kind: 'import', source: './parse.js', importKind: 'named' }],
  ['run', { kind: 'import', source: './run.js', importKind: 'named' }],
  ['vendored', { kind: 'import', source: './vendored.js', importKind: 'named' }],
  ['tree', { kind: 'variable', value: { kind: 'call', calleeKind: 'identifier', calleeName: 'parse', receiverRoot: null } }],
]);
const resolve = (source: string) =>
  ({ './parse.js': '/p/src/parse.ts', './run.js': '/p/src/run.ts', './vendored.js': '/p/src/vendored.ts' } as Record<string, string>)[source]
    ? { kind: 'in-repo' as const, path: ({ './parse.js': '/p/src/parse.ts', './run.js': '/p/src/run.ts', './vendored.js': '/p/src/vendored.ts' } as Record<string, string>)[source] }
    : { kind: 'unresolved' as const };
// vendored.ts resolves but was not analyzed in this run (a scoped audit).
const proof = { resolve, analyzedFiles: new Set(['/p/src/parse.ts', '/p/src/run.ts', FILE]) };
// run.ts's `run` executes the SQL it is handed: the cross-file provenance credits it.
const credited = new Map<string, any>([['run', { reason: 'wrapper', source: 'cross-file' }]]);
const keep = (roots: string[]) => [...provenDbActivity(FILE, new Set(roots), { bindings: bindings as any, dbProvenanced: credited }, new Set(['vitest', 'better-sqlite3']), proof)];

describe('provenDbActivity', () => {
  it('drops a root imported from a declared non-database package', () => {
    expect(keep(['expect'])).toEqual([]);
  });

  it('drops an in-repo import the cross-file provenance did not credit, and a local assigned from it', () => {
    expect(keep(['parse', 'tree'])).toEqual([]);
  });

  it('keeps an in-repo wrapper the provenance credits', () => {
    expect(keep(['run'])).toEqual(['run']);
  });

  it('keeps an import whose module this run did not analyze', () => {
    expect(keep(['vendored'])).toEqual(['vendored']);
  });

  it('keeps a root no import binds (trxClient reached through this), and a database import', () => {
    expect(keep(['trxClient', 'db'])).toEqual(['trxClient', 'db']);
  });
});
