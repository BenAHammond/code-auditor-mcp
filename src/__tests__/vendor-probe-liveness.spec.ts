/**
 * Item B (reissued) — vendor-probe *liveness* (a finding that appears only because
 * the probe supplied a method the old hand-kept list lacked).
 *
 * The derivation test (`vendor-probe-dataaccess.spec.ts`) pins that the probe
 * *adds* the vendor-only methods when a surface resolves. This test proves the
 * thing the derivation test cannot: that a real finding — `complex-query` on a
 * five-table Kysely chain whose fifth table is reachable only through `fullJoin`
 * — appears when the probe resolves a Kysely declaration from a tree's
 * `node_modules`, and disappears when the probe is absent. That is the
 * liveness the directive requires: "a finding that only appears because the probe
 * supplied a method the old hand-kept list lacked."
 *
 * The tree is built in the test's in-memory temp dir: a `kysely@0.29.6`
 * package whose two builder declarations carry the member names the probe
 * reads from the real 0.29.6 declarations (signatures reduced to `any`). The
 * source is the fixture `bench/corpus/vendor-probe/src/kysely-full-join.ts`,
 * which reaches five tables: four through the analyzer's
 * irreducible baseline grammar (`selectFrom`, `innerJoin`, `leftJoin`), the fifth
 * (`vet`) only through `fullJoin` — a member only the Kysely `SelectQueryBuilder`
 * declaration publishes. With the probe the chain yields five tables and
 * `complex-query` fires (5 > `joinedTableCount` = 4); without it the chain yields
 * four tables — exactly the threshold — and nothing fires.
 *
 * Nothing is installed or fetched: the test writes the package into memory, and
 * the probe reads the tree's declaration, never the registry.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeLanguages, initParsers } from '../languages/index.js';
import { resolveVendorSurfaces } from '../languages/typescript/vendorSurfaces.js';
import { EMPTY_VENDOR_SURFACES } from '../languages/dataAccess/vendorSets.js';
import type { VendorSurfaces } from '../languages/dataAccess/vendorSets.js';
import { runDataAccessSlice } from '../phase/runner.js';

const FIXTURE = fileURLToPath(new URL('../../bench/corpus/vendor-probe', import.meta.url));
const FIXTURE_SRC = path.join(FIXTURE, 'src', 'kysely-full-join.ts');

// Member names the probe reads from kysely@0.29.6's own declarations.
const QUERY_CREATOR_MEMBERS = 'deleteFrom insertInto mergeInto replaceInto selectFrom selectNoFrom updateTable with withPlugin withRecursive withSchema withoutPlugins';
const SELECT_QUERY_BUILDER_MEMBERS =
  '$asScalar $asTuple $assertType $call $castTo $if $narrowType as clearGroupBy clearLimit clearOffset clearOrderBy clearSelect clearWhere ' +
  'compile crossApply crossJoin crossJoinLateral distinct distinctOn except exceptAll execute executeTakeFirst executeTakeFirstOrThrow ' +
  'explain fetch forKeyShare forNoKeyUpdate forShare forUpdate fullJoin groupBy having havingRef innerJoin innerJoinLateral intersect ' +
  'intersectAll leftJoin leftJoinLateral limit modifyEnd modifyFront noWait offset orderBy outerApply rightJoin select selectAll ' +
  'skipLocked stream toOperationNode top union unionAll where whereRef withPlugin';

/**
 * A declaration body listing each name as an untyped method.
 * @param names Space-separated member names.
 * @returns One `name(...args: any[]): any;` line per name.
 */
function members(names: string): string {
  return names.split(' ').map((n) => `  ${n}(...args: any[]): any;`).join('\n');
}

/**
 * Write a project with kysely@0.29.6 installed into the in-memory temp dir.
 * @returns The project root.
 */
function kyselyTree(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'vendor-probe-liveness-'));
  const pkg = path.join(root, 'node_modules', 'kysely');
  mkdirSync(path.join(pkg, 'dist', 'query-builder'), { recursive: true });
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'kysely', version: '0.29.6' }));
  writeFileSync(path.join(pkg, 'dist', 'query-creator.d.ts'), `export declare class QueryCreator<DB> {\n  constructor(props: any);\n${members(QUERY_CREATOR_MEMBERS)}\n}\n`);
  writeFileSync(
    path.join(pkg, 'dist', 'query-builder', 'select-query-builder.d.ts'),
    `export interface SelectQueryBuilder<DB, TB extends keyof DB, O> {\n${members(SELECT_QUERY_BUILDER_MEMBERS)}\n}\n`,
  );
  return root;
}

let TREE: string;

beforeAll(async () => {
  initializeLanguages();
  await initParsers();
  TREE = kyselyTree();
});

afterAll(() => rmSync(TREE, { recursive: true, force: true }));

async function complexQueryFindings(vendorSurfaces: VendorSurfaces): Promise<string[]> {
  const content = readFileSync(FIXTURE_SRC, 'utf8');
  const findings = await runDataAccessSlice(
    [{ path: 'src/kysely-full-join.ts', content }],
    undefined,
    'postgresql',
    vendorSurfaces,
  );
  return findings.filter((f) => f.ruleId === 'complex-query').map((f) => f.message);
}

describe('vendor-probe liveness (item B, reissued)', () => {
  it('resolves the Kysely declaration from the tree node_modules, with path + version', () => {
    const s = resolveVendorSurfaces(TREE);
    expect(s.kyselySelectQueryBuilder).not.toBeNull();
    expect(s.kyselyQueryCreator).not.toBeNull();

    const qb = s.resolutions.find((r) => r.pkg === 'kysely' && r.type === 'SelectQueryBuilder')!;
    expect(qb.path).toContain('select-query-builder.d.ts');
    expect(qb.version).toBe('0.29.6');
    expect(qb.reason).toBeNull();

    // The probe-only join verb is a real member of the resolved declaration.
    expect(s.kyselySelectQueryBuilder!.has('fullJoin')).toBe(true);
    // And the baseline join verbs that are NOT Kysely verbs (`join`) are absent
    // from the declaration surface — the analyzer's baseline supplies them.
    expect(s.kyselySelectQueryBuilder!.has('join')).toBe(false);
  });

  it('a probe-only finding appears with the probe and is absent without it', async () => {
    const resolved = resolveVendorSurfaces(TREE);

    const withProbe = await complexQueryFindings(resolved);
    const withoutProbe = await complexQueryFindings(EMPTY_VENDOR_SURFACES);

    expect(withProbe).toEqual(['Query joins 5 tables in one query, more than the limit of 4.']);
    expect(withoutProbe).toEqual([]);
  });

  it('a tree where the vendor is not installed is unproven with a named reason', () => {
    const bare = mkdtempSync(path.join(tmpdir(), 'vendor-probe-liveness-bare-'));
    try {
      const s = resolveVendorSurfaces(bare);
      const kysely = s.resolutions.filter((r) => r.pkg === 'kysely');
      expect(kysely.length).toBe(2);
      for (const r of kysely) {
        expect(r.path).toBeNull();
        expect(r.version).toBeNull();
        expect(r.reason).toContain('not installed');
      }
      // An unproven Kysely surface means no join probe — the finding cannot fire.
      expect(s.kyselySelectQueryBuilder).toBeNull();
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});
