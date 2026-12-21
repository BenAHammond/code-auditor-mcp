/**
 * Full-analyzer audits of a fixture tree, for specs that pin a fixture's
 * complete finding set. The fixture is copied into a fresh temp directory
 * (the in-memory volume under the hermetic test layer) and audited there, so
 * every finding's path is relative to the fixture's root.
 */
import { expect } from 'vitest';
import { join, relative } from 'node:path';
import { mkdtemp, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createAuditRunner } from '../../auditRunner.js';
import type { Violation } from '../../types.js';

/**
 * Audit one fixture and return its findings as sorted
 * `analyzer::rule@file:line` keys.
 *
 * @param root - The directory holding the fixtures.
 * @param fixture - The fixture's directory name under `root`.
 * @returns The fixture's finding keys, sorted.
 */
export async function auditFixture(root: string, fixture: string): Promise<string[]> {
  // The prefix must not match a documentation exempt pattern ('mock',
  // 'fixture'): those are matched against the absolute path.
  const tmp = await mkdtemp(join(tmpdir(), 'ca-audit-'));
  try {
    await cp(join(root, fixture), tmp, { recursive: true });
    const result = await createAuditRunner({ projectRoot: tmp, writeToLedger: false }).run();
    const all: Violation[] = Object.values(result.analyzerResults).flatMap((r) => r.violations ?? []);
    return all
      .map((v) => {
        const file = v.file ? relative(tmp, v.file) : '(no file)';
        const rule = `${v.analyzer}::${v.rule ?? v.type ?? '(none)'}`;
        return `${rule}@${file}:${v.line ?? ''}`;
      })
      .sort();
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * Assert a fixture's complete finding set equals the declared list.
 *
 * @param root - The directory holding the fixtures.
 * @param fixture - The fixture's directory name under `root`.
 * @param expected - Every finding key the fixture must produce, in any order.
 */
export async function expectCompleteSet(root: string, fixture: string, expected: string[]): Promise<void> {
  expect(await auditFixture(root, fixture)).toEqual([...expected].sort());
}
